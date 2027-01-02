import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { normalizeAgentReportedFiles } from "./agent-reported-files.js";
import { executionSummary } from "./execution.js";

export function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

export const isTokenCount = (v) => Number.isFinite(v) && v >= 0;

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

// The plan as it stands on disk: agy can edit it after writing it. Only from agy's own folder for the
// session.
function planText({ path: file, inBrain, content }) {
  if (!inBrain) return content;
  try { return readFileSync(file, "utf8"); } catch { return content; }
}

const REFUSED = { refused: "it was refused", unanswered: "nobody answered in time", cancelled: "the turn ended first", unavailable: "agy offered no way to allow it once" };

const IMAGE = /\.(?:png|jpe?g|webp|gif)$/i;

// agy saves an image it generates in its own folder for the session and no frame names it; images it was
// sent go to a subfolder there (both measured, agy 1.6.7).
function generatedImages(sessionId, since) {
  const dir = path.join(homedir(), ".gemini", "antigravity-cli", "brain", sessionId);
  try {
    return readdirSync(dir).filter((name) => IMAGE.test(name)).map((name) => path.join(dir, name))
      // A file's time can trail Date.now() by some milliseconds.
      .filter((file) => statSync(file).mtimeMs >= since - 1000);
  } catch { return []; }
}

/** @param {ReturnType<typeof import("./turn-state.js").makeTurnState>} state @param {{ sessionId: string, resumed: boolean, workspace: string, replies: any[] }} opts */
export function sharedFields(state, { sessionId, resumed, workspace, replies }) {
  const files = normalizeAgentReportedFiles([...state.touched], workspace);
  const execution = executionSummary(state.toolCallRecords);
  const usage = readUsage(replies.map((r) => r?.usage));
  const approvedActions = [...state.approvals.values()].filter((a) => a.allowed).map((a) => a.action);
  const questions = state.openQuestions();
  return {
    sessionId,
    ...(resumed ? { resumed: true } : {}),
    // Absent means nothing reported, not nothing changed: shell edits emit no diff.
    ...(files.length ? { filesReportedByEditTools: files } : {}),
    ...(execution ? { execution } : {}),
    ...(usage ? { usage } : {}),
    ...(state.contextUsage ? { context: state.contextUsage } : {}),
    ...(approvedActions.length ? { approvedActions } : {}),
    ...(questions.length ? { questions } : {}),
  };
}

/** @param {ReturnType<typeof import("./turn-state.js").makeTurnState>} state */
export function refusalWarnings(state) {
  return [...state.approvals.values()].filter(({ answer }) => answer !== "allow").map(({ action, answer, allowed }) =>
    `Not approved${allowed ? " again" : ""}: ${action}, because ${REFUSED[answer]}. Do it yourself only if the user agrees.`);
}

// Synchronous, so nothing lands between the turn's end and its result.
/**
 * @param {any} turn the prompt reply that ended the turn
 * @param {ReturnType<typeof import("./turn-state.js").makeTurnState>} state
 * @param {{
 *   sessionId: string, resumed: boolean, workspace: string, mode: string, model?: string,
 *   servedModel?: string, effectiveEffort?: Record<string, string>, replies: any[],
 *   backgroundWaited?: number, backgroundWaitRanOut: boolean, warnings: string[], promptedAt: number,
 * }} opts
 */
export function buildResult(turn, state, {
  sessionId, resumed, workspace, mode, model, servedModel, effectiveEffort, replies,
  backgroundWaited, backgroundWaitRanOut, warnings, promptedAt,
}) {
  let result = state.text();
  const finalMessageAvailable = result.length > 0;
  let resultSource = finalMessageAvailable
    ? (state.sawToolCall ? "post-tool" : "tool-free-stream")
    : "none";
  const protocolWarnings = [];
  // An open ask_question whose questions were read is reported in questions, not as a warning.
  const askedOnly = state.openQuestions().length > 0 && state.backgroundToolCalls().length === 0;
  const openCalls = [...state.backgroundToolCalls(), ...(backgroundWaitRanOut ? state.subagentCalls : [])];
  if (state.activeToolCalls.size > 0 || openCalls.length > 0) {
    // Measured cases: a background command still running when the wait ran out, or an ask_question
    // waiting on the caller.
    if (!finalMessageAvailable && state.unfinishedToolText.trim()) result = state.unfinishedToolText;
    resultSource = result ? "unfinished-tool" : "none";
    // The open command if there is one, else the question; not the newest tool.
    const openId = openCalls[0] ?? [...state.activeToolCalls][0];
    const openLabel = state.toolLabels.get(openId) ?? state.lastToolLabel;
    // A refusal or output cap is not waited on, so a command can be open with no wait.
    const cause = !openCalls.length
      ? " agy is asking a question (ask_question), which a resume answers."
      : backgroundWaitRanOut
        ? ` It was still running after the bridge waited ${fmtDuration(backgroundWaited)}`
          + " (AGY_DELEGATE_BACKGROUND_WAIT_MS); it stops when the bridge stops agy."
        : ` agy ended the turn (${turn?.stopReason}) with it still running; it stops when the bridge stops agy.`;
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
    if (!state.refusedLast) protocolWarnings.push(
      "the agent ran a tool after its last message and never spoke again, so no final message closed the turn."
      + " result carries the last message before that tool call — it may be a preamble rather than the answer."
    );
  } else if (!finalMessageAvailable && !state.refusedLast) {
    protocolWarnings.push("the agent ended the turn without emitting any message; result is empty.");
  }
  for (const id of state.daemons) {
    protocolWarnings.push(`agy left a daemon running (${state.toolLabels.get(id) ?? "unnamed command"}); it stops with agy, when the delegation returns.`);
  }
  let stopReason;
  if (turn?.stopReason !== undefined) {
    if (typeof turn.stopReason !== "string") {
      protocolWarnings.push("stopReason dropped: ACP requires a string stop reason");
    } else if (turn.stopReason !== "end_turn") {
      // end_turn is the normal case; only other stop reasons are surfaced.
      stopReason = turn.stopReason;
    }
  }
  protocolWarnings.push(...refusalWarnings(state));
  /** @type {any} */
  const out = { result, ...sharedFields(state, { sessionId, resumed, workspace, replies }) };
  // resultSource appears only as a caveat.
  if (resultSource !== "post-tool" && resultSource !== "tool-free-stream") out.resultSource = resultSource;
  // Present when the served model differs from the requested one, so whenever model was omitted
  // and agy reports one.
  if (servedModel !== undefined && servedModel !== model) out.effectiveModel = servedModel;
  if (effectiveEffort !== undefined) out.effectiveEffort = effectiveEffort;
  if (stopReason !== undefined) out.stopReason = stopReason;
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
  const images = generatedImages(sessionId, promptedAt);
  if (images.length) out.generatedImages = images;
  protocolWarnings.push(...warnings);
  if (protocolWarnings.length) out.protocolWarnings = protocolWarnings;
  return out;
}
