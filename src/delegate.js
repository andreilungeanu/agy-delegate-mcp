import process from "node:process";
import { statSync } from "node:fs";
import path from "node:path";
import { AcpClient, GRACEFUL_STOP_MS } from "./acp-client.js";
import { DEFAULT_HARD_CAP_MS, SessionSupervisor } from "./session-supervisor.js";
import { normalizeAgentReportedFiles } from "./agent-reported-files.js";
import { isSubagentCall, isTerminalToolStatus, makeTurnState } from "./turn-state.js";
import { makeError, rpcNote } from "./errors.js";
import { buildContextBlocks } from "./context-blocks.js";
import { buildResult, fmtDuration, isTokenCount, refusalWarnings, sharedFields } from "./result.js";
import { MCP_WAIT_MS, waitForMcpServers } from "./mcp-servers.js";
import { SESSION_RETRY_MS, configureSession, openSession } from "./open-session.js";
import { transcriptFrames } from "./jsonrpc.js";
import { nativePath } from "./paths.js";

const DEFAULT_HANDSHAKE_MS = 60000;

const DEFAULT_BACKGROUND_WAIT_MS = 30 * 60 * 1000;
// How long agy gets to answer the cancel that ends such a wait; it took under 100 ms.
const CANCEL_ANSWER_MS = 2000;
const MAX_TIMER_MS = 2 ** 31 - 1;

// agy has no ask mode: ask runs as agent does, with ASK_PREAMBLE ahead of the spec. auto runs commands
// in agy's sandbox and reviews those that need to leave it.
const AGY_MODE = { agent: "auto", plan: "plan", ask: "auto" };
const ASK_PREAMBLE = "Answer the question below. Do not edit files or run commands that change state.";
const DEFAULT_HEARTBEAT_MS = 30000;

// A malformed or non-positive value falls back to the default, so a blank var (Number("") is 0)
// cannot arm a zero-length deadline. Node fires a delay above MAX_TIMER_MS after 1 ms.
function envMs(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_TIMER_MS) : fallback;
}

// The user's own choice for every run, which a call cannot take back.
export const alwaysApprove = () => /^(1|true)$/i.test((process.env.AGY_DELEGATE_ALWAYS_APPROVE ?? "").trim());

// A blank spec still costs a billed turn (agy replies "No prompt content provided").
function assertSpec(spec) {
  if (typeof spec === "string" && spec.trim() === "") {
    throw makeError("invalid-spec", "spec is empty. Provide a task brief.");
  }
}

// The agent's first write would create a missing directory, so a typo would start a parallel empty tree.
function assertDirectory(name, dir) {
  let stat;
  try { stat = statSync(dir); } catch {
    throw makeError("invalid-workspace", `${name} ${dir} does not exist. Create it first, or point at an existing directory.`);
  }
  if (!stat.isDirectory()) throw makeError("invalid-workspace", `${name} ${dir} is not a directory.`);
}

// Required: under npx or a plugin the server's cwd is a cache directory or the user's home, the
// wrong tree for an auto-approved agent.
function readWorkspace(given) {
  if (typeof given !== "string" || given.trim() === "") {
    throw makeError("invalid-workspace", "workspace is required. Name the directory the agent should work in.");
  }
  const workspace = nativePath(given);
  assertDirectory("workspace", workspace);
  return workspace;
}

// JSON-RPC's invalid request, unknown method and invalid params: agy did not start the prompt.
const REFUSED = new Set([-32600, -32601, -32602]);

// In agy's message when Google refuses a model call (HTTP 429): its servers are full, or the account is out of quota.
const CAPACITY_ERROR = /MODEL_CAPACITY_EXHAUSTED|experiencing high traffic/;
const QUOTA_ERROR = /RESOURCE_EXHAUSTED|credits balance is too low|QUOTA_(?:EXCEEDED|EXHAUSTED)|quota (?:reached|exceeded|exhausted|limit)|(?:exceeded|exhausted) your (?:current )?quota/i;

// agy sends a session's images again with every turn, so one Google refuses fails them all (measured, agy 1.6.7).
const REFUSED_MEDIA = /\bINVALID_MEDIA\b/;

// The same holds for a Claude model's thinking block whose signature the API refuses (measured, agy 1.6.7).
const REFUSED_THINKING = /Invalid `signature` in `thinking` block/;

// All agy says over ACP when Google wants the account verified (measured, agy 1.6.7). In a terminal it prints the link.
const VERIFY_ACCOUNT = /: Verification Required$/;

/** @param {string} message */
function agyErrorReason(message) {
  if (CAPACITY_ERROR.test(message)) return "rate-limited";
  return QUOTA_ERROR.test(message) ? "quota-exceeded" : "agent-error";
}

/**
 * @param {{
 *   spec?: string, mode?: string, resumeSessionId?: string, workspace?: string, additionalDirectories?: string[],
 *   approvals?: import("./request-router.js").Approvals, model?: string, effort?: string,
 *   contextFiles?: string[], clientFactory?: (opts: any) => any,
 *   handshakeMs?: number, hardCapMs?: number,
 *   onSessionReady?: (sessionId: string, client: any) => void,
 *   onPromptSent?: (sessionId: string, resumeNote?: string) => void,
 *   onTurnEnd?: () => void,
 *   onProgress?: (message: string) => void,
 *   progressThrottleMs?: number, heartbeatMs?: number, signal?: AbortSignal,
 *   ask?: import("./live-runs.js").AskCaller,
 *   backgroundSettleMs?: number, backgroundContinueMs?: number, backgroundWaitMs?: number,
 *   sessionRetryMs?: number, mcpWaitMs?: number,
 * }} [opts]
 */
export async function runDelegate({
  spec, mode = "agent", approvals = "auto", resumeSessionId, workspace: givenWorkspace, additionalDirectories,
  model, effort, contextFiles, clientFactory,
  handshakeMs, hardCapMs,
  onSessionReady, onPromptSent, onTurnEnd, onProgress, progressThrottleMs = 2000,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  signal,
  ask,
  sessionRetryMs = SESSION_RETRY_MS,
  mcpWaitMs = MCP_WAIT_MS,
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
  const workspace = readWorkspace(givenWorkspace);
  // agy gets them as paths of its own, so a relative one is read against workspace, as contextFiles are.
  const directories = (additionalDirectories ?? []).filter((dir) => dir.trim()).map((dir) => path.resolve(workspace, nativePath(dir)));
  for (const dir of directories) assertDirectory("additional directory", dir);
  assertSpec(spec);
  const agyMode = AGY_MODE[mode];
  if (!agyMode) throw makeError("invalid-mode", `mode must be agent, plan or ask; got ${JSON.stringify(mode)}.`);
  const promptText = mode === "ask" ? `${ASK_PREAMBLE}\n\n${spec}` : spec;
  const capMs = hardCapMs ?? envMs("AGY_DELEGATE_HARD_CAP_MS", DEFAULT_HARD_CAP_MS);
  const shakeMs = handshakeMs ?? envMs("AGY_DELEGATE_HANDSHAKE_MS", DEFAULT_HANDSHAKE_MS);
  const state = makeTurnState({ onProgress, progressThrottleMs });

  const make = clientFactory || ((opts) => new AcpClient(opts));
  let nobodyAnswered = false;
  let asking = 0;
  const client = make({
    cwd: workspace,
    additionalDirectories: directories,
    approvals: alwaysApprove() ? "always" : approvals,
    onAnswer: state.recordAnswer,
    ask: ask && (async (asks, { turnOver }) => {
      // The caller's time to answer is not agy's silence.
      asking += 1;
      limitWait();
      let replies;
      try {
        replies = await ask(asks, { said: state.textBeforeQuestion(), turnOver });
      } finally {
        asking -= 1;
        limitWait();
      }
      if (replies) return replies;
      const questions = asks.filter((a) => "question" in a);
      if (!questions.length) return undefined;
      state.unansweredQuestions.push(...questions);
      // agy reads no answer as "skipped" and works on without one (measured, agy 1.6.7), so the turn stops here.
      if (!turnOver.aborted) {
        nobodyAnswered = true;
        client.cancel(sessionId);
      }
      return undefined;
    }),
  });
  const supervisor = new SessionSupervisor(client, { handshakeMs: shakeMs, hardCapMs: capMs });
  const onAbort = () => supervisor.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  // agy takes the next prompt as its open question's answer, and can leave the call open. Closed as
  // the steer goes out, so its reply is the result, and kept per steer to reopen if agy rejects it.
  /** @type {any[][]} */
  const closedBySteer = [];
  const onSteer = () => {
    state.severalMessages = true;
    const ids = state.openQuestionCalls();
    for (const id of ids) state.updateToolStatus(id, "completed");
    closedBySteer.push(ids);
    limitWait();
  };
  client.on?.("steer", onSteer);

  // The bridge cannot see inside a shell command, so silence is reported, not acted on.
  let promptInFlight = false;
  let promptedAt = 0;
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
      const running = state.toolLabels.get([...state.subagentCalls, ...state.activeToolCalls].at(-1));
      if (running) parts.push(`running: ${running}`);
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
    // Array.isArray, not `|| []`: iterating a truthy non-array throws in the stdout handler, an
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
    const subagent = isSubagentCall(up.toolCallId, sessionId);
    state.lastFrameAt = Date.now();
    state.usageAfterActivity = up.sessionUpdate === "usage_update";
    if (state.opensBlank(up)) return limitWait();
    if (!subagent) {
      state.noteModelError(up);
      state.noteReply(up);
    }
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
      if (subagent) state.noteSubagentCall(up.toolCallId, state.toolCallRecords.get(up.toolCallId)?.status);
      if (up.sessionUpdate === "tool_call") {
        if (!subagent) state.startTool(up.toolCallId, up.status, up.name ?? up.title);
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
      } else if (!subagent) {
        state.updateToolStatus(up.toolCallId, up.status);
        // agy closed the call itself, so a refused steer has nothing to reopen.
        if (isTerminalToolStatus(up.status)) {
          for (const [i, ids] of closedBySteer.entries()) closedBySteer[i] = ids.filter((id) => id !== up.toolCallId);
        }
      }
      if (input?.IsDaemon === true && !subagent) state.markDaemon(up.toolCallId);
      // The opening frame's questions win; an update fills them in when it had none.
      if (state.isQuestion(up.toolCallId) && (up.sessionUpdate === "tool_call" || !state.questions.has(up.toolCallId))) {
        state.recordQuestions(up.toolCallId, (up.rawInput ?? up.args)?.questions);
      }
      if (!isArtifact) recordDiffs(up.content);
    }
    limitWait();
    if (up.sessionUpdate === "agent_message_chunk" && up.content?.text) {
      const text = up.content.text;
      state.startMessage(up.messageId);
      if (state.collectingResult()) state.appendResult(text);
      else if (state.activeToolCalls.size > 0) state.unfinishedToolText += text;
      state.messages.push(text);
    }
  });

  // agy answers a prompt once its background work has ended, and a command that waits for input never does
  // (measured, agy 1.6.7). So the wait is limited from agy's last frame, and ends in a cancel.
  /** @type {NodeJS.Timeout | undefined} */
  let waitLimit;
  let promptOpen = false;
  let waitCancelled = false;
  /** @type {(reply: any) => void} */
  let giveUp;
  /** @type {Promise<any>} */
  const noAnswer = new Promise((resolve) => { giveUp = resolve; });
  const limitWait = () => {
    clearTimeout(waitLimit);
    if (!promptOpen || asking || !state.awaitedCalls().length) return;
    waitLimit = setTimeout(() => {
      backgroundWaited = backgroundWaitMs;
      backgroundWaitRanOut = waitCancelled = true;
      // From here on agy only closes its calls, and the result names the one that was open.
      promptInFlight = false;
      client.cancel(sessionId);
      setTimeout(giveUp, CANCEL_ANSWER_MS, { ok: true, value: {}, seq: Infinity }).unref();
    }, backgroundWaitMs);
  };
  const answerTo = async (sent) => {
    promptOpen = true;
    limitWait();
    try {
      return await Promise.race([sent, noAnswer]);
    } finally {
      promptOpen = false;
      clearTimeout(waitLimit);
    }
  };

  // agy up to 1.5.14 ends the turn with the command open instead; kept alive, it finishes the command and
  // continues unprompted, closing with a usage_update (measured). Stopping agy at end_turn would kill it.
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
  // False when the resume failed and a fresh session opened instead.
  let resumed = false;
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
  /** @type {string[]} */
  let settingWarnings = [];
  const contextWarnings = [];
  const mcpWarnings = [];
  try {
    const res = await supervisor.supervise(async () => {
      await client.start();
      await client.initialize();
      const sess = await openSession(client, resumeSessionId, workspace, sessionRetryMs);
      sessionId = sess.sessionId;
      resumeError = sess.resumeError;
      resumed = !!resumeSessionId && sessionId === resumeSessionId;
      supervisor.setSessionId(sessionId);
      onSessionReady?.(sessionId, client);
      ({ servedModel, effectiveEffort, warnings: settingWarnings } = await configureSession(client, {
        sessionId, resumed, model, effort, mode: agyMode, isSettled: () => supervisor.settled,
      }));
      state.reset();
      supervisor.promptStarted();
      startHeartbeat();
      try {
        // agy offers a turn only the tools of the servers ready when its prompt comes (measured, agy 1.6.7).
        const late = await waitForMcpServers({
          pid: client.child?.pid, token: client.serverToken, waitMs: mcpWaitMs,
          onWait: (names) => { try { onProgress?.(`waiting for MCP servers: ${names.join(", ")}`.slice(0, 200)); } catch {} },
        });
        if (late.length) mcpWarnings.push(`MCP servers still starting when last checked, so agy may have run without their tools: ${late.join(", ")}`);
        const blocks = await buildContextBlocks(contextFiles, workspace, client, contextWarnings);
        // Raised with the prompt, so frames sent while attachments were read are not folded in.
        promptInFlight = true;
        promptedAt = Date.now();
        const first = client.sendTaskPrompt(
          sessionId,
          [{ type: "text", text: promptText }, ...blocks],
          { steerPrefix: mode === "ask" ? ASK_PREAMBLE : undefined },
        );
        // Every argument has been accepted and steers are open, so a caller may stop waiting.
        try { onPromptSent?.(sessionId, resumeNote()); } catch {}
        const settled = await answerTo(first);
        let turn = settled.ok ? settled.value : undefined;
        let turnError = "error" in settled ? settled.error : undefined;
        let turnSeq = settled.seq;
        replies = settled.ok ? [turn] : [];
        // A steer settles the prompt before it at once with end_turn, so the turn ends with the
        // newest steer's reply. Each pass re-checks for a background command.
        for (;;) {
          if (waitCancelled) return { ...turn, stopReason: "end_turn" };
          // Only end_turn leaves a backgrounded command (measured); a refusal or output cap is not
          // waited on.
          if (turn?.stopReason === "end_turn" && !state.modelError && !client.hasSteer?.() && (state.backgroundToolCalls().length || waitInterrupted)
            && await waitForBackground() === "cancelled") {
            return { ...turn, stopReason: "cancelled" };
          }
          const steer = client.takeSteer?.();
          if (!steer) break;
          const reply = await answerTo(steer);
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
          throw makeError(agyErrorReason(state.modelError), `agy's model call failed: ${state.modelError}`);
        }
        return turn;
      } finally {
        // Ended in the same tick as the last check above, so no steer lands unread.
        client.endTurn();
        promptOpen = false;
        clearTimeout(waitLimit);
        // Cleared before the awaits below, so a frame trailing the settled turn is not folded in.
        promptInFlight = false;
      }
    });
    state.thoughts.end();
    state.messages.end();
    const warnings = [];
    if (resumeError) warnings.push(`resuming ${resumeSessionId} failed, started a fresh session: ${resumeError}`);
    if (nobodyAnswered) warnings.push("nobody answered agy's question in time, so the turn was stopped; resume the session with the answers.");
    warnings.push(...settingWarnings, ...mcpWarnings, ...contextWarnings, ...frameWarnings, ...steerWarnings);
    out = buildResult(res, state, {
      sessionId, resumed, workspace, mode, model, servedModel, effectiveEffort, replies,
      backgroundWaited, backgroundWaitRanOut, warnings, promptedAt,
    });
    return out;
  } catch (err) {
    // A cancel before the prompt is the outcome the caller asked for: there was no turn to fail.
    if (err?.reason === "cancelled-in-setup" && sessionId) {
      out = { result: "", sessionId, resultSource: "none", stopReason: "cancelled" };
      if (resumed) out.resumed = true;
      if (resumeError) out.protocolWarnings = [`resuming ${resumeSessionId} failed, started a fresh session: ${resumeError}`];
      return out;
    }
    // A JSON-RPC code means agy answered with an error: a rejected argument (-32602) or a failure
    // of its own (-32603). -32000 is ACP's auth_required, agy's answer to opening a session when signed out.
    const fromAgy = !err?.reason && typeof err?.code === "number";
    const reason = err?.reason || (err?.code === -32000 ? "not-signed-in"
      : fromAgy ? agyErrorReason(err.message) : undefined);
    failure = { cause: err, reason, notes: [], details: undefined };
    const said = state.wholeReplies();
    const warnings = [...refusalWarnings(state), ...settingWarnings];
    if (sessionId) {
      failure.details = {
        ...(said ? { result: said } : {}), ...sharedFields(state, { sessionId, resumed, workspace, replies }),
        ...(warnings.length ? { protocolWarnings: warnings } : {}),
      };
    }
    const { notes } = failure;
    if (fromAgy) notes.push(rpcNote(err));
    if (!err?.reason && err?.code === -32000) notes.push(". agy is not signed in: run agy once in a terminal and sign in, then retry.");
    if (reason === "agent-error" && VERIFY_ACCOUNT.test(err.message)) notes.push(". Google wants the account verified: run agy once in a terminal, open the link it shows, then retry.");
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
    if (sessionId && reason === "agent-error" && REFUSED_MEDIA.test(err.message)) {
      notes.push(` Start a new session without that file: ${sessionId} sends it again on every turn.`);
    } else if (sessionId && reason === "agent-error" && REFUSED_THINKING.test(err.message)) {
      notes.push(` Start a new session: ${sessionId} sends the refused block again on every turn.`);
    } else if (sessionId) notes.push(` Resume with resumeSessionId ${sessionId}.`);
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
