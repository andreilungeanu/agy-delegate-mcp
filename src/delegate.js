import process from "node:process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync, statSync, realpathSync } from "node:fs";
// Async: a sync read on the server's one thread stalls every other delegation. The statSync calls
// below are pre-spawn argument validation and stay sync.
import { readFile } from "node:fs/promises";
import { AcpClient, GRACEFUL_STOP_MS } from "./acp-client.js";
import { DEFAULT_HARD_CAP_MS, SessionSupervisor } from "./session-supervisor.js";
import { normalizeAgentReportedFiles } from "./agent-reported-files.js";
import { isTerminalToolStatus, makeTurnState } from "./turn-state.js";
import { makeError } from "./errors.js";
import { effortSettings, optionsFrom, resolveEffort, allowedValues } from "./model-options.js";
import { transcriptFrames } from "./jsonrpc.js";
import { recallSettings, recordSettings } from "./session-settings.js";

// The model a session runs when the caller sets none and the session has no model on record.
export const DEFAULT_MODEL = "gemini-helium";
export const DEFAULT_HANDSHAKE_MS = 60000;

export const DEFAULT_BACKGROUND_WAIT_MS = 10 * 60 * 1000;

// agy has no ask mode: ask runs as agent does, with ASK_PREAMBLE ahead of the spec. auto runs commands
// in agy's sandbox and reviews those that need to leave it.
const AGY_MODE = { agent: "auto", plan: "plan", ask: "auto" };
const ASK_PREAMBLE = "Answer the question below. Do not edit files or run commands that change state.";
const DEFAULT_HEARTBEAT_MS = 30000;

// A malformed or non-positive value falls back to the default, so a blank var (Number("") is 0)
// cannot arm a zero-length deadline.
function envMs(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

// A blank spec still costs a billed turn (agy replies "No prompt content provided").
function assertSpec(spec) {
  if (typeof spec === "string" && spec.trim() === "") {
    throw makeError("invalid-spec", "spec is empty. Provide a task brief.");
  }
}

// Required: under npx or a plugin the server's cwd is a cache directory or the user's home, the
// wrong tree for an auto-approved agent. Must exist: the agent's first write would create it, so a
// typo would start a parallel empty tree.
function assertWorkspace(workspace) {
  if (typeof workspace !== "string" || workspace.trim() === "") {
    throw makeError("invalid-workspace", "workspace is required. Name the directory the agent should work in.");
  }
  let stat;
  try {
    stat = statSync(workspace);
  } catch {
    throw makeError("invalid-workspace", `workspace ${workspace} does not exist. Create it first, or point at an existing directory.`);
  }
  if (!stat.isDirectory()) {
    throw makeError("invalid-workspace", `workspace ${workspace} is not a directory.`);
  }
}

const IMAGE_MIME = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp",
};
// Base64 inflates by a third and every byte lands in the prompt, unlike a link.
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

// A resource_link passes a path, so the agent spends prompt space only on what it opens; images
// have no link form and go inline (both measured on agy 1.5.13, links outside the workspace too).
// Images are gated on the advertised capability, since an agent may drop an unsupported block
// silently, and every skip is reported.
async function buildContextBlocks(contextFiles, workspace, client, warnings) {
  const blocks = [];
  // A glob plus an explicit path can resolve to one file; sending it twice wastes prompt space.
  const seen = new Set();
  // Grouped: a wrong workspace misses every attachment at once. Other skips are reported per entry.
  const notFound = [];
  const root = path.resolve(workspace || process.cwd());
  const identKey = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  for (const entry of contextFiles || []) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const abs = path.resolve(workspace || process.cwd(), entry);
    let canonical;
    try {
      canonical = realpathSync(abs);
    } catch {
      const missKey = identKey(abs);
      if (seen.has(missKey)) continue;
      seen.add(missKey);
      notFound.push(entry);
      continue;
    }
    const key = identKey(canonical);
    if (seen.has(key)) continue;
    seen.add(key);
    let stat;
    try {
      stat = statSync(canonical);
    } catch {
      notFound.push(entry);
      continue;
    }
    if (!stat.isFile()) {
      warnings.push(`contextFile ${entry} skipped: not a file`);
      continue;
    }
    const mimeType = IMAGE_MIME[path.extname(canonical).toLowerCase()];
    if (mimeType) {
      if (!client?.agentCapabilities?.promptCapabilities?.image) {
        warnings.push(`contextFile ${entry} skipped: this agent does not accept image prompts`);
        continue;
      }
      if (stat.size > MAX_IMAGE_BYTES) {
        warnings.push(`contextFile ${entry} skipped: ${Math.round(stat.size / 1024)}KB exceeds the ${MAX_IMAGE_BYTES / 1024 / 1024}MB image limit`);
        continue;
      }
      try {
        blocks.push({ type: "image", mimeType, data: (await readFile(canonical)).toString("base64") });
      } catch (err) {
        warnings.push(`contextFile ${entry} skipped: could not read image (${err?.code || "read failed"})`);
      }
      continue;
    }
    blocks.push({ type: "resource_link", uri: pathToFileURL(canonical).href, name: path.basename(canonical) });
  }
  if (notFound.length) {
    warnings.push(
      `contextFile${notFound.length > 1 ? "s" : ""} skipped: ${notFound.length} not found under ${root}`
      + ` — ${notFound.join(", ")}`
    );
  }
  return blocks;
}

// agy answers a resume of an unknown id and a failed read of a real one with the same -32603.
// session/list settles it: only an id missing from it justifies a fresh session.
async function sessionExists(client, sessionId) {
  try {
    const listed = await client.listSessions();
    if (!Array.isArray(listed?.sessions)) return undefined;
    return listed.sessions.some((s) => s?.sessionId === sessionId);
  } catch {
    return undefined;
  }
}

// agy fails a session/new with this -32603 when agy processes start at the same time; on the same
// process a second request 500 ms later opened the session (measured, agy 1.5.15).
const STARTUP_RACE = /^Failed to start Antigravity conversation(:|$)/;
const SESSION_RETRY_MS = 500;

async function newSession(client, workspace, retryMs) {
  try {
    return await client.newSession(workspace);
  } catch (err) {
    if (err?.reason || err?.code !== -32603 || !STARTUP_RACE.test(err?.message ?? "")) throw err;
    await new Promise((resolve) => setTimeout(resolve, retryMs));
    // After a cancel the wire has left setup, and the client refuses this without sending it.
    return client.newSession(workspace);
  }
}

// The request and code of an error agy answered with, as " (session/new JSON-RPC -32603)"; else "".
function rpcNote(err) {
  if (err?.reason || typeof err?.code !== "number") return "";
  return ` (${err.method ? `${err.method} ` : ""}JSON-RPC ${err.code})`;
}

async function openSession(client, resumeSessionId, workspace, retryMs) {
  if (!resumeSessionId) return newSession(client, workspace, retryMs);
  try {
    await client.resumeSession(resumeSessionId, workspace);
    return { sessionId: resumeSessionId };
  } catch (err) {
    if ((await sessionExists(client, resumeSessionId)) !== false) {
      throw makeError(
        "resume-failed",
        `session ${resumeSessionId} could not be resumed: ${err?.message || String(err)}${rpcNote(err)}.`
        + ` The session was not resumed and no fresh session was started — retry, or omit`
        + ` resumeSessionId to start fresh deliberately.`
      );
    }
    // Kept, so the caller can tell a stale id from a mistyped one.
    const fresh = await newSession(client, workspace, retryMs);
    return { ...fresh, resumeError: `agy has no session ${resumeSessionId}` };
  }
}

const isTokenCount = (v) => Number.isFinite(v) && v >= 0;

// The session/prompt reply's token counts cover that turn alone (measured, agy 1.5.14). Only ACP's
// numeric fields are kept. A steered turn has one reply per prompt; they are summed.
const USAGE_FIELDS = ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens", "totalTokens"];
const BREAKDOWN_FIELDS = new Set(["cachedReadTokens", "cachedWriteTokens", "thoughtTokens"]);
export function readUsage(raws) {
  const reported = raws.filter((raw) => raw && typeof raw === "object" && USAGE_FIELDS.some((k) => isTokenCount(raw[k])));
  // The totals count only when every reply that reported usage carried them; summed from some of
  // them they would understate the turn. A breakdown field a reply left out is zero for it.
  const fields = USAGE_FIELDS.filter((k) => reported.length && (BREAKDOWN_FIELDS.has(k)
    ? reported.some((raw) => isTokenCount(raw[k]))
    : reported.every((raw) => isTokenCount(raw[k]))));
  if (!fields.length) return undefined;
  return { scope: "turn", ...Object.fromEntries(fields.map((k) => [k, reported.reduce((sum, raw) => sum + (isTokenCount(raw[k]) ? raw[k] : 0), 0)])) };
}

// The newest commands, where a test run usually lands, plus older ones that failed.
export const RECENT_COMMANDS = 8;
export const OLDER_FAILED_COMMANDS = 5;
const MAX_COMMAND_CHARS = 150;

const commandFailed = (c) => (c.exitCode !== undefined && c.exitCode !== 0) || (c.status !== undefined && c.status !== "completed");

// agy reports a non-zero exit as completed, so exitCode is the outcome. agy's own files (the plan)
// are reported as plan and artifacts instead.
export function executionSummary(records) {
  const calls = [...records.values()].filter((r) => !r.artifact);
  if (!calls.length) return undefined;
  // A Map, so a kind such as "constructor" or "__proto__" is counted, not read off Object.
  const kinds = new Map();
  for (const r of calls) kinds.set(r.kind || "other", (kinds.get(r.kind || "other") ?? 0) + 1);
  // Keyed by the full text, so two commands sharing a truncated prefix stay apart. Re-inserting
  // moves a command to its last run.
  /** @type {Map<string, { runs: number, exitCode?: number, status?: string }>} */
  const byText = new Map();
  for (const r of calls) {
    if (r.kind !== "execute") continue;
    const text = String(r.command ?? r.title ?? "");
    const runs = (byText.get(text)?.runs ?? 0) + 1;
    byText.delete(text);
    byText.set(text, { runs, exitCode: r.exitCode, status: r.status });
  }
  const all = [...byText].map(([text, c]) => ({ text, ...c }));
  const recent = all.slice(-RECENT_COMMANDS);
  const olderFailed = all.slice(0, -RECENT_COMMANDS).filter(commandFailed).slice(-OLDER_FAILED_COMMANDS);
  const listed = [...olderFailed, ...recent].map((c) => ({
    command: c.text.length > MAX_COMMAND_CHARS ? c.text.slice(0, MAX_COMMAND_CHARS) + "…" : c.text,
    ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}),
    ...(c.status !== undefined && c.status !== "completed" ? { status: c.status } : {}),
    ...(c.runs > 1 ? { runs: c.runs } : {}),
  }));
  /** @type {{ toolCalls: Record<string, number>, commands?: any[], commandsOmitted?: number }} */
  const out = { toolCalls: Object.fromEntries(kinds) };
  if (listed.length) out.commands = listed;
  if (all.length > listed.length) out.commandsOmitted = all.length - listed.length;
  return out;
}

// JSON-RPC's invalid request, unknown method and invalid params: agy did not start the prompt.
const REFUSED = new Set([-32600, -32601, -32602]);

// In agy's message when Google refuses a model call over quota (HTTP 429).
const QUOTA_ERROR = /RESOURCE_EXHAUSTED|QUOTA_(?:EXCEEDED|EXHAUSTED)|quota (?:reached|exceeded|exhausted|limit)|(?:exceeded|exhausted) your (?:current )?quota/i;

// The plan as it stands on disk: agy can edit it after writing it. Only from agy's own folder for the
// session, and in one step, so nothing lands between the turn's end and its result.
function planText({ path: file, inBrain, content }) {
  if (!inBrain) return content;
  try { return readFileSync(file, "utf8"); } catch { return content; }
}

function modelOption(configOptions) {
  return (Array.isArray(configOptions) ? configOptions : []).find((o) => o?.id === "model");
}

function configOptionValue(configOptions, id) {
  const opt = (Array.isArray(configOptions) ? configOptions : []).find((o) => o?.id === id);
  return typeof opt?.currentValue === "string" ? opt.currentValue : undefined;
}

// agy leaves auto out of a session's modes where the machine or the account has none, a session on an API
// key included. In default it asks before each command, which the request router approves. No list, no check.
function offeredMode(sessionModes, mode) {
  const offered = Array.isArray(sessionModes?.availableModes) ? sessionModes.availableModes : [];
  return mode === "auto" && offered.length > 0 && !offered.some((m) => m?.id === "auto") ? "default" : mode;
}

// The model option's values are the accepted base ids (the thinking level is set separately).
// Checked here because agy's -32602 "Unknown model ID" names none. No list, no check.
function assertKnownModel(configOptions, model) {
  const ids = allowedValues(modelOption(configOptions));
  if (ids.length === 0 || ids.includes(model)) return;
  throw makeError(
    "unknown-model",
    `Unknown model ${JSON.stringify(model)}. agy offers: ${ids.join(", ")}. Set the thinking level with effort, not a model id suffix.`
  );
}

// Sent only when the selected model advertises the exact value, so a bad one never reaches a billed
// prompt. Missing capability data is reported as such, not as a caller error.
async function applyEffort(client, sessionId, model, value, modelOptions) {
  const resolved = resolveEffort(modelOptions, value);
  if (resolved.status === "unavailable") {
    throw makeError(
      "effort-options-unavailable",
      `Cannot validate effort ${JSON.stringify(value)} for ${JSON.stringify(model)}:`
        + " the selected model did not report a usable effort option list."
    );
  }
  if (resolved.status === "unrecognized") {
    throw makeError(
      "invalid-effort",
      `Model ${JSON.stringify(model)} advertised no option the bridge recognizes as effort.`
        + ` Advertised: ${JSON.stringify(resolved.advertised)}.`
        + " If one of these is an effort setting, the bridge failed to recognize it — report that rather than retrying."
    );
  }
  if (resolved.status === "invalid") {
    throw makeError(
      "invalid-effort",
      `Invalid effort ${JSON.stringify(value)} for ${JSON.stringify(model)}.`
        + ` Accepted: ${JSON.stringify(resolved.accepted)}.`
    );
  }
  return client.setConfigOption(sessionId, resolved.id, resolved.value);
}

/**
 * @param {{
 *   spec?: string, mode?: string, resumeSessionId?: string, workspace?: string,
 *   model?: string, effort?: string,
 *   contextFiles?: string[], clientFactory?: (opts: any) => any,
 *   handshakeMs?: number, hardCapMs?: number, timeoutMs?: number,
 *   onSessionReady?: (sessionId: string, client: any) => void,
 *   onPromptSent?: (sessionId: string, resumeNote?: string) => void,
 *   onTurnEnd?: () => void,
 *   onProgress?: (message: string) => void,
 *   progressThrottleMs?: number, heartbeatMs?: number, signal?: AbortSignal,
 *   backgroundSettleMs?: number, backgroundContinueMs?: number, backgroundWaitMs?: number,
 *   sessionRetryMs?: number,
 * }} [opts]
 */
export async function runDelegate({
  spec, mode = "agent", resumeSessionId, workspace,
  model, effort, contextFiles, clientFactory,
  handshakeMs, hardCapMs, timeoutMs,
  onSessionReady, onPromptSent, onTurnEnd, onProgress, progressThrottleMs = 2000,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  signal,
  sessionRetryMs = SESSION_RETRY_MS,
  // Quiet after agy's closing usage_update before its continuation counts as over, and how long
  // to wait for a continuation that never starts once every background call has finished.
  backgroundSettleMs = 2000,
  backgroundContinueMs = 60000,
  // A backgrounded command that never ends would otherwise hold the delegation to the hard cap.
  backgroundWaitMs = envMs("AGY_DELEGATE_BACKGROUND_WAIT_MS", DEFAULT_BACKGROUND_WAIT_MS),
} = {}) {
  // No await between here and the abort listener: addEventListener does not replay a past abort.
  // Thrown rather than supervisor.abort(), which before supervise() settles with nothing listening.
  if (signal?.aborted) {
    throw makeError("aborted", "delegation aborted by MCP host.");
  }
  // Before the spawn: validating later costs a process, a handshake and a billed turn.
  assertWorkspace(workspace);
  assertSpec(spec);
  const agyMode = AGY_MODE[mode];
  if (!agyMode) throw makeError("invalid-mode", `mode must be agent, plan or ask; got ${JSON.stringify(mode)}.`);
  const promptText = mode === "ask" ? `${ASK_PREAMBLE}\n\n${spec}` : spec;
  const capMs = hardCapMs ?? timeoutMs ?? envMs("AGY_DELEGATE_HARD_CAP_MS", DEFAULT_HARD_CAP_MS);
  const shakeMs = handshakeMs ?? envMs("AGY_DELEGATE_HANDSHAKE_MS", DEFAULT_HANDSHAKE_MS);
  const state = makeTurnState({ onProgress, progressThrottleMs });

  const make = clientFactory || ((opts) => new AcpClient(opts));
  const client = make({ cwd: workspace });
  const supervisor = new SessionSupervisor(client, { handshakeMs: shakeMs, hardCapMs: capMs });
  const onAbort = () => supervisor.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  // agy takes the next prompt as its open question's answer, and can leave the call open. Closed as
  // the steer goes out, so its reply is the result, and kept per steer to reopen if agy rejects it.
  /** @type {any[][]} */
  const closedBySteer = [];
  const onSteer = () => {
    const ids = state.openQuestionCalls();
    for (const id of ids) state.updateToolStatus(id, "completed");
    closedBySteer.push(ids);
  };
  client.on?.("steer", onSteer);

  // The bridge cannot see inside a shell command, so silence is reported, not acted on.
  let promptInFlight = false;
  let heartbeat = null;
  const startHeartbeat = () => {
    // Setup orphaned by a trip must not arm a timer the teardown has already cleared.
    if (!(heartbeatMs > 0) || supervisor.settled) return;
    const startedAt = Date.now();
    heartbeat = setInterval(() => {
      const parts = [
        `still working — ${fmtDuration(Date.now() - startedAt)} elapsed`,
        `last agent frame ${fmtDuration(supervisor.msSinceActivity())} ago`,
      ];
      if (state.lastToolLabel) parts.push(`running: ${state.lastToolLabel}`);
      try { onProgress?.(parts.join(", ").slice(0, 200)); } catch {}
    }, heartbeatMs);
    heartbeat.unref?.();
  };

  // Collected as frames arrive; merged into protocolWarnings at the end.
  const frameWarnings = [];
  const steerWarnings = [];

  // Diff blocks name the files an edit tool changed: agy sends them on the finished
  // tool_call_update, or on tool_call when the call arrives already finished.
  const recordDiffs = (content) => {
    // Array.isArray, not `|| []`: iterating a truthy non-array throws in the readline callback, an
    // uncaught exception that takes down the server.
    for (const c of Array.isArray(content) ? content : []) {
      if (!c || typeof c !== "object" || Array.isArray(c) || typeof c.type !== "string"
        || (c.type === "diff" && (typeof c.path !== "string" || !c.path))) {
        const warning = "malformed tool content dropped: expected content blocks with string diff paths";
        if (!frameWarnings.includes(warning)) frameWarnings.push(warning);
        continue;
      }
      if (c.type === "diff") {
        state.touched.add(c.path);
        // Named as the result names it: agy's /C:/… spelling, resolved against the workspace.
        try { onProgress?.("editing " + normalizeAgentReportedFiles([c.path], workspace)[0]); } catch {}
      }
    }
  };

  // Only frames inside the prompt count, not those sent while the session opens.
  client.on("update", (u) => {
    if (!promptInFlight) return;
    // One session per agy process today; the check keeps another session's frames out regardless.
    if (sessionId && typeof u?.sessionId === "string" && u.sessionId !== sessionId) return;
    const up = u?.update || {};
    state.lastFrameAt = Date.now();
    state.usageAfterActivity = up.sessionUpdate === "usage_update";
    state.noteModelError(up);
    if (up.sessionUpdate === "usage_update" && isTokenCount(up.used) && isTokenCount(up.size) && up.size > 0) {
      state.contextUsage = { used: up.used, size: up.size };
    }
    // agy titles the turn shortly after the prompt; shown live and in stall errors, not in the result.
    if (up.sessionUpdate === "session_info_update" && typeof up.title === "string" && up.title) {
      if (up.title !== state.sessionTitle) { try { onProgress?.(`turn titled: ${up.title}`.slice(0, 200)); } catch {} }
      state.sessionTitle = up.title;
    }
    if (up.sessionUpdate === "agent_thought_chunk" && up.content?.text) {
      state.thoughts.push(up.content.text);
    }
    if (up.sessionUpdate === "tool_call" || up.sessionUpdate === "tool_call_update") {
      // An artifact is agy's own file (the plan, in its brain directory), not a workspace edit.
      const input = up.rawInput ?? up.args;
      const isArtifact = state.recordToolCall(up, state.recordArtifact(input, { kind: up.kind, sessionId }));
      if (up.sessionUpdate === "tool_call") {
        state.startTool(up.toolCallId, up.status, up.name ?? up.title);
        const label = String(up.title || up.kind || "tool");
        const path = up.locations?.[0]?.path;
        // One line of at most 200 characters for progress and errors: a command's title is its whole
        // command line, newlines included. agy's titles usually name the file, with forward slashes,
        // so the path is appended only when the title lacks it.
        const slashed = (s) => String(s).replace(/\\/g, "/");
        const named = path && slashed(label).includes(slashed(path));
        state.lastToolLabel = (label + (path && !named ? " — " + path : "")).replace(/\s+/g, " ").trim().slice(0, 200);
        if (up.toolCallId != null) state.toolLabels.set(up.toolCallId, state.lastToolLabel);
        try { onProgress?.(("running: " + state.lastToolLabel).slice(0, 200)); } catch {}
      } else {
        state.updateToolStatus(up.toolCallId, up.status);
        // agy closed the call itself, so a refused steer has nothing to reopen.
        if (isTerminalToolStatus(up.status)) {
          for (const [i, ids] of closedBySteer.entries()) closedBySteer[i] = ids.filter((id) => id !== up.toolCallId);
        }
      }
      if (input?.IsDaemon === true) state.markDaemon(up.toolCallId);
      // The opening frame's questions win; an update fills them in when it had none.
      if (state.isQuestion(up.toolCallId) && (up.sessionUpdate === "tool_call" || !state.questions.has(up.toolCallId))) {
        state.recordQuestions(up.toolCallId, (up.rawInput ?? up.args)?.questions);
      }
      if (!isArtifact) recordDiffs(up.content);
    }
    if (up.sessionUpdate === "agent_message_chunk" && up.content?.text) {
      const text = up.content.text;
      if (state.collectingResult()) state.appendResult(text);
      else if (state.activeToolCalls.size > 0) state.unfinishedToolText += text;
      state.messages.push(text);
    }
  });

  // agy backgrounds a shell command that outlasts WaitMsBeforeAsync and ends the turn; kept alive, it
  // finishes the command and continues the turn unprompted, closing with a usage_update (measured,
  // agy 1.5.14). Stopping agy at end_turn would kill the command. The hard cap still bounds the wait.
  let backgroundWaited;
  // Set only when the wait ran its full length, which is what the warning blames.
  let backgroundWaitRanOut = false;
  // One clock per delegation, kept across steered turns.
  let backgroundStartedAt;
  // A steer cut the wait short: if agy refuses it, the continuation is still to come.
  let waitInterrupted = false;
  const waitForBackground = async () => {
    const label = state.toolLabels.get(state.backgroundToolCalls()[0]) ?? state.lastToolLabel ?? "tool";
    try { onProgress?.(`waiting for agy's background command: ${label}`.slice(0, 200)); } catch {}
    const startedAt = (backgroundStartedAt ??= Date.now());
    waitInterrupted = false;
    for (;;) {
      await new Promise((r) => setTimeout(r, Math.min(250, backgroundSettleMs)));
      backgroundWaited = Date.now() - startedAt;
      // The delegation already failed (agent exit, abort, hard cap): nobody reads this wait.
      if (supervisor.settled) return;
      // Ahead of the deadline, so a cancel or steer in the last tick is not lost to it. After a
      // cancel agy closes the call without the usage_update that would end a continuation.
      if (client.phase === "cancelled") return "cancelled";
      // A steer redirects the turn; its own prompt reply is what ends it now.
      if (client.hasSteer?.()) { waitInterrupted = true; return; }
      if (state.modelError) return;
      if (backgroundWaited >= backgroundWaitMs) { backgroundWaitRanOut = true; return; }
      if (state.backgroundToolCalls().length) continue;
      const quietMs = Date.now() - state.lastFrameAt;
      if (state.usageAfterActivity && quietMs >= backgroundSettleMs) return;
      // Everything finished but agy never closed a continuation: stop waiting for one.
      if (quietMs >= backgroundContinueMs) return;
    }
  };

  let sessionId;
  let resumeError;
  // Otherwise a resume hint reads as continuing work that was never in context.
  const resumeNote = () => (resumeError
    ? `resuming ${resumeSessionId} had already failed (${resumeError}), so this ran as a fresh session and none of that earlier work was in context.`
    : undefined);
  /** @type {{ cause: any, reason?: string, notes: string[], details?: Record<string, any> } | undefined} */
  let failure;
  /** @type {any} */
  let out;
  let servedModel;
  let effectiveEffort;
  // The prompt replies that make up the turn: one, plus one per steer.
  /** @type {any[]} */
  let replies = [];
  let noSettingsRecord = false;
  let defaultUnavailable = false;
  /** @type {string | undefined} */
  let retiredModel;
  /** @type {string | undefined} */
  let retiredEffort;
  const contextWarnings = [];
  try {
    const res = await supervisor.supervise(async () => {
      await client.start();
      await client.initialize();
      const sess = await openSession(client, resumeSessionId, workspace, sessionRetryMs);
      sessionId = sess.sessionId;
      resumeError = sess.resumeError;
      supervisor.setSessionId(sessionId);
      onSessionReady?.(sessionId, client);
      // The options in force, replaced by each config reply. A resumed session opens at agy's
      // defaults (agy #1460), so model, effort and mode are compared and re-sent every time.
      let options = client.configOptions;
      // Only a resume that took inherits: a fallback to a fresh session is a different session.
      let earlier = resumeSessionId && sessionId === resumeSessionId ? await recallSettings(sessionId) : undefined;
      // None for a session this plugin never ran, or last ran past the time a record is kept.
      noSettingsRecord = !!resumeSessionId && sessionId === resumeSessionId && !earlier && model === undefined;
      // The default applies only where agy offers it: an account without it runs agy's own default.
      const offered = allowedValues(modelOption(options));
      // A record outlives the model it names: agy may have retired it since.
      if (model === undefined && earlier?.model !== undefined && offered.length > 0 && !offered.includes(earlier.model)) {
        retiredModel = earlier.model;
        earlier = undefined;
      }
      defaultUnavailable = model === undefined && earlier?.model === undefined
        && offered.length > 0 && !offered.includes(DEFAULT_MODEL);
      const targetModel = model ?? earlier?.model ?? (defaultUnavailable ? configOptionValue(options, "model") : DEFAULT_MODEL);
      // A remembered effort holds only on the model it was set for: another model may not offer it.
      let targetEffort = effort ?? (targetModel === earlier?.model ? earlier?.effort : undefined);
      if (targetModel !== undefined) {
        assertKnownModel(options, targetModel);
        if (configOptionValue(options, "model") !== targetModel) {
          options = optionsFrom(await client.setConfigOption(sessionId, "model", targetModel));
        }
      }
      // Kept across the effort reply, which may carry only the option it changed.
      const modelBeforeEffort = configOptionValue(options, "model");
      // As with the model: only a level the caller names is worth failing over.
      if (effort === undefined && targetEffort !== undefined && resolveEffort(options, targetEffort).status !== "matched") {
        retiredEffort = targetEffort;
        targetEffort = undefined;
      }
      if (targetEffort !== undefined) {
        const target = targetModel ?? modelBeforeEffort ?? "the session's model";
        options = optionsFrom(await applyEffort(client, sessionId, target, targetEffort, options));
      }
      servedModel = configOptionValue(options, "model") ?? modelBeforeEffort;
      // Saved once agy accepted them, and not by a setup that a cancel left running.
      if (!supervisor.settled) await recordSettings(sessionId, { model: targetModel ?? servedModel, effort: targetEffort });
      // What agy reported in force, never the requested value.
      effectiveEffort = effortSettings(options);
      await client.setMode(sessionId, offeredMode(client.sessionModes, agyMode));
      state.reset();
      supervisor.promptStarted();
      startHeartbeat();
      try {
        const blocks = await buildContextBlocks(contextFiles, workspace, client, contextWarnings);
        // Raised with the prompt, so frames sent while attachments were read are not folded in.
        promptInFlight = true;
        const first = client.sendTaskPrompt(
          sessionId,
          [{ type: "text", text: promptText }, ...blocks],
          { steerPrefix: mode === "ask" ? ASK_PREAMBLE : undefined },
        );
        // Every argument has been accepted and steers are open, so a caller may stop waiting.
        try { onPromptSent?.(sessionId, resumeNote()); } catch {}
        const settled = await first;
        let turn = settled.ok ? settled.value : undefined;
        let turnError = "error" in settled ? settled.error : undefined;
        let turnSeq = settled.seq;
        replies = settled.ok ? [turn] : [];
        // A steer settles the prompt before it at once with end_turn, so the turn ends with the
        // newest steer's reply. Each pass re-checks for a background command.
        for (;;) {
          // Only end_turn leaves a backgrounded command (measured); a refusal or output cap is not
          // waited on.
          if (turn?.stopReason === "end_turn" && !state.modelError && !client.hasSteer?.() && (state.backgroundToolCalls().length || waitInterrupted)
            && await waitForBackground() === "cancelled") {
            return { ...turn, stopReason: "cancelled" };
          }
          const steer = client.takeSteer?.();
          if (!steer) break;
          const reply = await steer;
          const closed = closedBySteer.shift() ?? [];
          if (reply.ok) {
            waitInterrupted = false;
            turn = reply.value;
            turnError = undefined;
            turnSeq = reply.seq;
            replies.push(turn);
          } else if (reply.seq < turnSeq || REFUSED.has(reply.error?.code)) {
            // It never ran: that turn stands, and the warning tells the caller.
            steerWarnings.push(`a steer was rejected by agy and did not redirect the turn: ${reply.error?.message || String(reply.error)}`);
            // Its questions stay closed if a steer queued behind it reaches agy.
            if (closedBySteer.length) closedBySteer[0].push(...closed);
            else for (const id of closed) state.reopenTool(id);
          } else {
            // Failed after taking the turn over: the turn failed, unless a steer queued behind it
            // succeeds.
            turn = undefined;
            turnError = reply.error;
            turnSeq = reply.seq;
          }
        }
        if (turnError) throw turnError;
        if (turn?.stopReason === "end_turn" && state.modelError) {
          throw makeError(QUOTA_ERROR.test(state.modelError) ? "quota-exceeded" : "agent-error", `agy's model call failed: ${state.modelError}`);
        }
        return turn;
      } finally {
        // Ended in the same tick as the last check above, so no steer lands unread.
        client.endTurn();
        // Cleared before the awaits below, so a frame trailing the settled turn is not folded in.
        promptInFlight = false;
      }
    });
    state.thoughts.end();
    state.messages.end();
    let result = state.text();
    const finalMessageAvailable = result.length > 0;
    let resultSource = finalMessageAvailable
      ? (state.sawToolCall ? "post-tool" : "tool-free-stream")
      : "none";
    const protocolWarnings = [];
    // An open ask_question whose questions were read is reported in questions, not as a warning.
    const questions = state.openQuestions();
    const askedOnly = questions.length > 0 && state.backgroundToolCalls().length === 0;
    if (!finalMessageAvailable && state.activeToolCalls.size > 0) {
      // Measured cases (agy 1.5.14): a background command still running when the wait ran out, or an
      // ask_question waiting on the caller.
      result = state.unfinishedToolText;
      resultSource = result ? "unfinished-tool" : "none";
      // The open command if there is one, else the question; not the newest tool.
      const openId = state.backgroundToolCalls()[0] ?? [...state.activeToolCalls][0];
      const openLabel = state.toolLabels.get(openId) ?? state.lastToolLabel;
      // A refusal or output cap is not waited on, so a command can be open with no wait.
      const cause = !state.backgroundToolCalls().length
        ? " agy is asking a question (ask_question), which a resume answers."
        : backgroundWaitRanOut
          ? ` agy moved it to the background, and it was still running after the bridge waited ${fmtDuration(backgroundWaited)}`
            + " (AGY_DELEGATE_BACKGROUND_WAIT_MS); it stops when the bridge stops agy."
          : ` agy ended the turn (${res?.stopReason}) with it still running; it stops when the bridge stops agy.`;
      if (!askedOnly) {
        protocolWarnings.push(
          `the turn ended with a tool call still running (${openLabel ?? "unnamed tool"}).`
          + cause
          + (result ? " result is agy's message from while it ran." : " agy sent no message while it ran.")
        );
      }
    } else if (!finalMessageAvailable && state.discardedResult) {
      result = state.discardedResult;
      resultSource = "pre-tool-fallback";
      protocolWarnings.push(
        "the agent ran a tool after its last message and never spoke again, so no final message closed the turn."
        + " result carries the last message before that tool call — it may be a preamble rather than the answer."
      );
    } else if (!finalMessageAvailable) {
      protocolWarnings.push("the agent ended the turn without emitting any message; result is empty.");
    }
    for (const id of state.daemons) {
      protocolWarnings.push(`agy left a daemon running (${state.toolLabels.get(id) ?? "unnamed command"}); it stops with agy, when the delegation returns.`);
    }
    let stopReason;
    if (res?.stopReason !== undefined) {
      if (typeof res.stopReason !== "string") {
        protocolWarnings.push("stopReason dropped: ACP requires a string stop reason");
      } else if (res.stopReason !== "end_turn") {
        // end_turn is the normal case; only other stop reasons are surfaced.
        stopReason = res.stopReason;
      }
    }
    out = {
      result,
      sessionId,
    };
    // Absent means nothing reported, not nothing changed: shell edits emit no diff.
    const filesReported = normalizeAgentReportedFiles([...state.touched], workspace);
    if (filesReported.length) out.filesReportedByEditTools = filesReported;
    if (questions.length) out.questions = questions;
    const execution = executionSummary(state.toolCallRecords);
    if (execution) out.execution = execution;
    // resultSource appears only as a caveat; resumed only when a resume took.
    if (resultSource !== "post-tool" && resultSource !== "tool-free-stream") out.resultSource = resultSource;
    if (!!resumeSessionId && sessionId === resumeSessionId) out.resumed = true;
    // Present when the served model differs from the requested one, so whenever model was omitted
    // and agy reports one.
    if (servedModel !== undefined && servedModel !== model) out.effectiveModel = servedModel;
    if (effectiveEffort !== undefined) out.effectiveEffort = effectiveEffort;
    if (stopReason !== undefined) out.stopReason = stopReason;
    const usage = readUsage(replies.map((r) => r?.usage));
    if (usage) out.usage = usage;
    if (state.contextUsage) out.context = state.contextUsage;
    // In plan mode agy's message points at the plan; the artifact's content is the plan. Other
    // artifacts are listed by path and summary.
    const artifacts = [...state.artifacts.values()];
    const planArtifact = mode === "plan" ? artifacts.findLast((a) => a.written) ?? artifacts.at(-1) : undefined;
    if (planArtifact) {
      const detail = planText(planArtifact);
      out.plan = {
        path: planArtifact.path,
        ...(planArtifact.summary !== undefined ? { overview: planArtifact.summary } : {}),
        ...(detail !== undefined ? { detail } : {}),
      };
    }
    const others = artifacts
      .filter((a) => a !== planArtifact)
      .map((a) => ({ path: a.path, ...(a.summary !== undefined ? { summary: a.summary } : {}) }));
    if (others.length) out.artifacts = others;
    if (resumeError) protocolWarnings.push(`resuming ${resumeSessionId} failed, started a fresh session: ${resumeError}`);
    if (defaultUnavailable) {
      protocolWarnings.push(`${DEFAULT_MODEL}, the default model, is not offered on this account, so agy's default${servedModel ? ` (${servedModel})` : ""} ran. Pass model to choose one.`);
    }
    if (retiredModel) {
      protocolWarnings.push(`agy no longer offers ${retiredModel}, the model set earlier on this session, so it ran${servedModel ? ` ${servedModel}` : " the default model"}. Pass model to choose one.`);
    }
    if (retiredEffort) {
      protocolWarnings.push(`${servedModel ?? "The model"} no longer offers ${retiredEffort}, the effort set earlier on this session, so it ran at agy's level for the model. Pass effort to choose one.`);
    }
    if (noSettingsRecord) {
      protocolWarnings.push(`There is no record of the model set earlier on this session, so it ran the default model${servedModel ? ` (${servedModel})` : ""}. Pass model to choose one.`);
    }
    protocolWarnings.push(...contextWarnings);
    protocolWarnings.push(...frameWarnings);
    protocolWarnings.push(...steerWarnings);
    if (protocolWarnings.length) out.protocolWarnings = protocolWarnings;
    return out;
  } catch (err) {
    // A cancel before the prompt is the outcome the caller asked for: there was no turn to fail.
    if (err?.reason === "cancelled-in-setup" && sessionId) {
      out = { result: "", sessionId, resultSource: "none", stopReason: "cancelled" };
      if (resumeSessionId && sessionId === resumeSessionId) out.resumed = true;
      if (resumeError) out.protocolWarnings = [`resuming ${resumeSessionId} failed, started a fresh session: ${resumeError}`];
      return out;
    }
    // A JSON-RPC code means agy answered with an error: a rejected argument (-32602) or a failure
    // of its own (-32603). -32000 is ACP's auth_required, sent by agy from session/new when signed out.
    const fromAgy = !err?.reason && typeof err?.code === "number";
    const reason = err?.reason || (err?.code === -32000 ? "not-signed-in"
      : fromAgy ? (QUOTA_ERROR.test(err.message) ? "quota-exceeded" : "agent-error") : undefined);
    failure = { cause: err, reason, notes: [], details: undefined };
    if (sessionId) {
      const files = normalizeAgentReportedFiles([...state.touched], workspace);
      const execution = executionSummary(state.toolCallRecords);
      const usage = readUsage(replies.map((r) => r?.usage));
      failure.details = {
        sessionId,
        ...(resumeSessionId && sessionId === resumeSessionId ? { resumed: true } : {}),
        ...(files.length ? { filesReportedByEditTools: files } : {}),
        ...(execution ? { execution } : {}),
        ...(usage ? { usage } : {}),
        ...(state.contextUsage ? { context: state.contextUsage } : {}),
      };
    }
    const { notes } = failure;
    if (fromAgy) notes.push(rpcNote(err));
    if (!err?.reason && err?.code === -32000) notes.push(". agy is not signed in: run agy once in a terminal and sign in, then retry.");
    // A bare duration cannot tell a wedged agent from a slow command, so name what was outstanding.
    const isTimeout = reason === "hard-cap";
    // A handshake timeout gets the forensics but not the long-command advice: no prompt was sent.
    const isStall = isTimeout || reason === "handshake-timeout";
    // Not on an abort: a cancelled request gets no response, and a cancelled task keeps its own
    // status message.
    if (isStall || reason === "agent-exit") {
      const age = fmtDuration(supervisor.msSinceActivity());
      notes.push(`\n\nLast ACP frame ${age} ago${state.lastToolLabel ? `; last tool call: ${state.lastToolLabel}` : ""}.`);
      if (state.sessionTitle) notes.push(` The agent titled this turn ${JSON.stringify(state.sessionTitle)}.`);
    }
    // Any failure after the session opens leaves a live session, unknown-model and effort included.
    if (resumeError) notes.push(` Note: ${resumeNote()}`);
    if (sessionId) notes.push(` Resume with resumeSessionId ${sessionId}.`);
    if (isTimeout) {
      notes.push(" agy does not stream shell output over ACP, so a long-running command emits"
        + " nothing until it exits. Split the command, run it in the background and poll, or raise AGY_DELEGATE_HARD_CAP_MS.");
    }
    // Opt-in: raw frames help only when debugging the bridge, and cost the caller context.
    const frames = transcriptFrames();
    if (frames > 0) {
      try {
        const transcript = client.getTranscript?.(frames);
        if (transcript) notes.push(`\n\n--- recent ACP transcript (last ${frames} frames) ---\n` + transcript);
      } catch {}
    }
  } finally {
    // The turn is decided; what follows is teardown. The server stops treating a cancel as aimed
    // at a running turn.
    try { onTurnEnd?.(); } catch {}
    clearInterval(heartbeat);
    signal?.removeEventListener("abort", onAbort);
    client.off?.("steer", onSteer);
    try { supervisor.finish(); } catch {}
    // Graceful after a completed turn, so agy closes its conversation database; a stall, abort or
    // exit is killed at once.
    const killNow = signal?.aborted || ["handshake-timeout", "hard-cap", "aborted", "agent-exit"].includes(failure?.reason);
    // Awaited, so agy has exited when the caller gets the result, or a warning says the exit could not
    // be confirmed; otherwise agy holds the workspace as its cwd (deleting it fails with EBUSY on Windows).
    const exited = await client.stop({ graceMs: killNow ? 0 : GRACEFUL_STOP_MS });
    if (exited === false) {
      const pid = client.child?.pid;
      const note = `the bridge stopped agy${pid ? ` (pid ${pid})` : ""} but could not confirm that agy and its processes exited; they may still be running.`;
      // The result or the error is already decided; the note rides on whichever is going out.
      if (failure) failure.notes.push(` Note: ${note}`);
      else if (out) (out.protocolWarnings ??= []).push(note);
    }
  }
  // After teardown, so the exit note it adds is in the message.
  const { cause, reason, notes, details } = failure;
  throw makeError(reason, (cause?.message || String(cause)) + notes.join(""), { code: cause?.code, cause, details });
}
