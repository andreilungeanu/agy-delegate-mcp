// Everything describing the turn in progress, reset as one before the prompt. freshFields() is the
// single declaration reset() applies, so a field added there is reset too.

const RECOMMENDED = /^\(Recommended\)\s*/;

export const isTerminalToolStatus = (status) =>
  status === "completed" || status === "failed" || status === "cancelled";

// Each stream reports its newest complete sentence, at most one per throttle window.
// Capital-letter boundary: an agent can stream sentences with no separator between them.
const SENTENCE_END = /[.!?](?=\s|[A-Z])|\n/;
const MARKDOWN_LINE = /^(?:[|#>`~*_=+-]|\d+[.)]\s)/;
/**
 * @param {string} prefix
 * @param {((message: string) => void) | undefined} onProgress
 * @param {number} throttleMs
 */
function progressStream(prefix, onProgress, throttleMs) {
  let buf = "", pending = null, lastEmit = 0;
  const flush = (force) => {
    if (pending === null || (!force && Date.now() - lastEmit < throttleMs)) return;
    lastEmit = Date.now();
    try { onProgress?.(prefix + pending); } catch {}
    pending = null;
  };
  const take = (s) => {
    const line = s.replace(/\s+/g, " ").trim().slice(0, 200);
    if (line.length > 3 && !MARKDOWN_LINE.test(line)) pending = line;
    flush(false);
  };
  return {
    push(text) {
      buf += text;
      for (let m; (m = SENTENCE_END.exec(buf)); buf = buf.slice(m.index + 1)) {
        take(buf.slice(0, m.index + 1));
      }
      if (buf.length > 300) { take(buf); buf = ""; }
    },
    end() { take(buf); buf = ""; flush(true); },
    reset() { buf = ""; pending = null; },
  };
}

// agy reports a model call it gave up on (quota, connection, safety filter) as a one-chunk message, then
// answers end_turn (measured, agy 1.6.7). Both line breaks are part of it, so an answer that quotes one is
// not taken for it.
const MODEL_ERROR = /^\n⚠ (?:agent executor error: )?([\s\S]+)\n$/;
// Tools whose work reports back in a later message, with no tool call in between.
const REPORTS_LATER = /^(?:invoke_subagent|manage_subagents|send_message|schedule|swarm|run_workflow)$/;

// agy forwards a subagent's calls on the main session, their ids led by the subagent's own session id
// (measured, agy 1.6.7).
const SUBAGENT_CALL = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):/i;
/** @param {any} toolCallId @param {string | undefined} sessionId */
export const isSubagentCall = (toolCallId, sessionId) => {
  const owner = SUBAGENT_CALL.exec(String(toolCallId))?.[1];
  return owner !== undefined && owner.toLowerCase() !== sessionId?.toLowerCase();
};

/** @param {string[]} replies */
const joinReplies = (replies) => replies.filter((text) => text.trim()).map((text) => text.replace(/^\n+/, "")).join("\n\n");

// The single declaration of what a turn accumulates.
function freshFields() {
  return {
    resultChunks: [],
    // The id of the message being streamed; agy 1.5 sends none.
    messageId: undefined,
    // Set by a steer and by work that reports after its call (a subagent, a timer, a daemon, a command in
    // the background): agy then speaks several times, and each message counts.
    severalMessages: false,
    // The text of agy's model step in progress, and whether a usage_update has ended the step.
    reply: "",
    replyEnded: false,
    // The same for a step without text: agy has nothing more to say until open work reports back.
    stepEnded: false,
    // Whole replies agy gave before the work it waited for reported back.
    keptReplies: [],
    // Text a later tool call superseded: usually a preamble, but it can be the whole answer when
    // agy replies and then runs one more command. Handed back, labelled, only when nothing else is.
    discardedResult: "",
    // Message text sent since a still-running tool call started; handed back only when the turn
    // ends with the call unfinished (a backgrounded command or ask_question).
    unfinishedToolText: "",
    sawToolCall: false,
    collectingPostToolResult: false,
    activeToolCalls: new Set(),
    // The same for subagents' calls, which neither end nor interrupt what agy itself says.
    subagentCalls: new Set(),
    approvals: new Map(),
    // agy ends its turn on a refusal, with no message.
    refusedLast: false,
    // Commands agy started with IsDaemon (a dev server): they run until agy exits, so they hold
    // neither the turn nor the final message.
    daemons: new Set(),
    // Tool name per call id, to tell an ask_question (waits on the caller) from a backgrounded
    // command (finishes by itself).
    toolNames: new Map(),
    // The one-line label per call id, so a warning names the call still open, not the newest one.
    toolLabels: new Map(),
    // Set by a usage_update, cleared by any other frame: agy closes a completed turn, prompted or
    // not, with one.
    usageAfterActivity: false,
    // The newest usage_update's { used, size }; unlike the reply's usage it covers a continuation.
    contextUsage: undefined,
    lastFrameAt: 0,
    // Ids seen terminal, so a stale non-terminal re-send cannot discard a collected final message.
    finishedToolCalls: new Set(),
    // agy's artifacts (the plan): write_file calls carrying ArtifactMetadata, and later edits of
    // those files, in ~/.gemini/antigravity-cli/brain/<sessionId>/. Keyed by path.
    artifacts: new Map(),
    touched: new Set(),
    // One record per tool call, in first-seen order, for the execution summary: agy re-sends
    // finished calls, so their frames merge.
    toolCallRecords: new Map(),
    // The questions of each ask_question call, normalized, by call id.
    questions: new Map(),
    // Asked mid-turn, with no answer in time or before the turn ended.
    unansweredQuestions: [],
    // What agy said before its last question, so the next one does not repeat it.
    saidBeforeQuestion: "",
    // The error agy closed the turn with, when its last message is one.
    modelError: undefined,
    lastToolLabel: null,
    sessionTitle: undefined,
  };
}

/**
 * @param {{ onProgress?: (message: string) => void, progressThrottleMs?: number }} [opts]
 */
export function makeTurnState({ onProgress, progressThrottleMs = 2000 } = {}) {
  const state = {
    ...freshFields(),
    thoughts: progressStream("thinking: ", onProgress, progressThrottleMs),
    messages: progressStream("agy: ", onProgress, progressThrottleMs),

    reset() {
      Object.assign(state, freshFields());
      state.thoughts.reset();
      state.messages.reset();
    },

    // Later text or a call that starts means agy went on; a blank chunk or a finished call sent again
    // does not.
    noteModelError(up) {
      const text = up.sessionUpdate === "agent_message_chunk" ? String(up.content?.text ?? "") : "";
      if (text.trim()) {
        const continues = up.messageId !== undefined && up.messageId === state.messageId;
        state.modelError = continues ? undefined : MODEL_ERROR.exec(text)?.[1].trim();
      } else if (up.sessionUpdate === "tool_call" && !isTerminalToolStatus(up.status)) {
        state.modelError = undefined;
      }
    },

    // A usage_update ends each model step, ahead of the calls that step makes (measured, agy 1.6.7). So a
    // reply it ended is a whole one when the next step starts with no call in between.
    noteReply(up) {
      const text = up.sessionUpdate === "agent_message_chunk" ? up.content?.text : undefined;
      const ends = up.sessionUpdate === "usage_update";
      if (text || ends || up.sessionUpdate === "tool_call" || up.sessionUpdate === "agent_thought_chunk") state.stepEnded = ends;
      if (up.sessionUpdate === "tool_call") {
        state.reply = "";
        state.replyEnded = false;
      } else if (text || ends || up.sessionUpdate === "agent_thought_chunk") {
        if (state.replyEnded) state.keepReply();
        if (text) state.reply += text;
        // A call still open while agy speaks is in the background, and reports back in a later message.
        if (text && state.backgroundToolCalls().length) state.severalMessages = true;
        if (ends) state.replyEnded = state.reply.trim() !== "";
      }
    },

    // With nothing running to report back, it is a reply agy broke off: startMessage drops that one.
    keepReply() {
      if (state.severalMessages) {
        state.keptReplies.push(state.reply);
        state.resultChunks.length = 0;
        state.unfinishedToolText = "";
      }
      state.reply = "";
      state.replyEnded = false;
    },

    // Empty when blank. agy opens every message after the turn's first with two line breaks.
    text() {
      return joinReplies([...state.keptReplies, state.replyEnded ? state.reply : state.resultChunks.join("")]);
    },

    // Without a message agy was still writing, or one that only announced a call.
    wholeReplies() {
      return joinReplies([...state.keptReplies, state.replyEnded ? state.reply : ""]);
    },

    resetResult() {
      state.discardedResult = state.text() || state.discardedResult;
      state.resultChunks.length = 0;
    },

    // agy opens a message with line breaks, and one that says nothing more replaces nothing.
    opensBlank(up) {
      return up.sessionUpdate === "agent_message_chunk" && up.messageId !== undefined && up.messageId !== state.messageId
        && !String(up.content?.text ?? "").trim();
    },

    // A second message with no tool call in between replaces the first: agy threw that reply away (a
    // dropped stream, the output limit, a malformed call) and asked its model again (measured, agy 1.6.7).
    startMessage(id) {
      if (id === undefined || id === state.messageId) return;
      if (state.messageId !== undefined && !state.severalMessages) state.resultChunks.length = 0;
      state.messageId = id;
    },

    // Uncapped: a cap would return a partial answer as the whole one.
    appendResult(text) {
      state.resultChunks.push(text);
    },

    noteSubagentCall(toolCallId, status) {
      if (isTerminalToolStatus(status)) state.subagentCalls.delete(toolCallId);
      else state.subagentCalls.add(toolCallId);
    },

    startTool(toolCallId, status, name) {
      if (toolCallId != null && name) state.toolNames.set(toolCallId, String(name));
      state.refusedLast = false;
      if (REPORTS_LATER.test(name)) state.severalMessages = true;
      state.unfinishedToolText = "";
      state.sawToolCall = true;
      state.collectingPostToolResult = false;
      state.resetResult();
      state.daemons.delete(toolCallId);
      if (toolCallId != null && !isTerminalToolStatus(status)) {
        state.activeToolCalls.add(toolCallId);
        // A fresh tool_call frame for a finished id is the agent reusing it, not history.
        if (state.finishedToolCalls.delete(toolCallId)) state.questions.delete(toolCallId);
      }
      if (toolCallId != null && isTerminalToolStatus(status)) state.finishedToolCalls.add(toolCallId);
      if (isTerminalToolStatus(status) && state.activeToolCalls.size === 0) state.collectingPostToolResult = true;
    },

    // Takes a running call out of the turn's way; text sent while it alone ran is part of the result.
    markDaemon(toolCallId) {
      if (!state.activeToolCalls.delete(toolCallId)) return;
      state.daemons.add(toolCallId);
      state.severalMessages = true;
      if (state.activeToolCalls.size > 0) return;
      state.collectingPostToolResult = true;
      if (state.unfinishedToolText) state.appendResult(state.unfinishedToolText);
    },

    updateToolStatus(toolCallId, status) {
      if (!status) return;
      if (state.daemons.has(toolCallId)) {
        if (isTerminalToolStatus(status)) { state.daemons.delete(toolCallId); state.finishedToolCalls.add(toolCallId); }
        return;
      }
      if (toolCallId != null && !isTerminalToolStatus(status) && state.finishedToolCalls.has(toolCallId)) return;
      if (!state.sawToolCall) {
        state.sawToolCall = true;
        state.resetResult();
      }
      if (isTerminalToolStatus(status)) {
        if (toolCallId != null) {
          state.activeToolCalls.delete(toolCallId);
          state.finishedToolCalls.add(toolCallId);
        }
        if (state.activeToolCalls.size === 0 && !state.collectingPostToolResult) {
          // Drop text sent while tools ran; the guard above keeps a late duplicate from wiping a
          // collected final message.
          state.resetResult();
          state.collectingPostToolResult = true;
        }
      } else {
        state.collectingPostToolResult = false;
        state.resetResult();
        if (toolCallId != null) state.activeToolCalls.add(toolCallId);
      }
    },

    // Reopens a call the bridge closed itself, for a steer agy then rejected. Text collected since
    // goes with the open call, as it would have had the call stayed open.
    reopenTool(toolCallId) {
      state.finishedToolCalls.delete(toolCallId);
      state.unfinishedToolText += state.text();
      state.updateToolStatus(toolCallId, "pending");
    },

    // Unfinished calls that end on their own: a backgrounded command or a scheduled wake-up. An
    // ask_question waits on the caller instead, so it is never waited for.
    backgroundToolCalls() {
      return [...state.activeToolCalls].filter((id) => !state.isQuestion(id));
    },

    // The calls agy waits on with nothing left to do itself, its subagents' included. None while it asks
    // something: that wait is the caller's.
    awaitedCalls() {
      if (!state.stepEnded || state.openQuestionCalls().length) return [];
      return [...state.backgroundToolCalls(), ...state.subagentCalls];
    },

    isQuestion(id) {
      return /ask_question/.test(state.toolNames.get(id) ?? "");
    },

    // agy sends rawInput.questions as [{question, options[], is_multi_select}], marking one option
    // "(Recommended) ". Entries without a question string are dropped; false when none is left.
    recordQuestions(id, raw) {
      if (id == null || !Array.isArray(raw)) return false;
      const questions = raw.filter((q) => q && typeof q.question === "string" && q.question).map((q) => {
        const options = (Array.isArray(q.options) ? q.options : []).filter((o) => typeof o === "string");
        const marked = options.find((o) => RECOMMENDED.test(o));
        return {
          question: q.question,
          options: options.map((o) => o.replace(RECOMMENDED, "")),
          ...(q.is_multi_select === true ? { multiSelect: true } : {}),
          ...(marked !== undefined ? { recommended: marked.replace(RECOMMENDED, "") } : {}),
        };
      });
      if (!questions.length) return false;
      state.questions.set(id, questions);
      return true;
    },

    // The ask_question calls still open, in the order agy asked them.
    openQuestionCalls() {
      return [...state.activeToolCalls].filter((id) => state.isQuestion(id));
    },

    // agy can ask again for the same action: the last answer stands, and an approval stays on record as it ran.
    recordAnswer({ action, details }, answer, toolCallId) {
      // A command runs from its approval on, not from its request.
      const rec = state.toolCallRecords.get(toolCallId);
      if (rec) rec.startedAt = Date.now();
      state.refusedLast = answer !== "allow";
      const key = `${action}\n${details}`;
      state.approvals.set(key, { action, answer, allowed: answer === "allow" || state.approvals.get(key)?.allowed === true });
    },

    openQuestions() {
      if (state.unansweredQuestions.length) return state.unansweredQuestions;
      return state.openQuestionCalls().flatMap((id) => state.questions.get(id) ?? []);
    },

    // agy's message ahead of a question, once.
    textBeforeQuestion() {
      const text = state.text() || state.discardedResult;
      if (text === state.saidBeforeQuestion) return undefined;
      state.saidBeforeQuestion = text;
      return text;
    },

    // True while a message chunk still belongs in the result: before any tool ran, or after
    // the last one finished.
    collectingResult() {
      return !state.sawToolCall || (state.collectingPostToolResult && state.activeToolCalls.size === 0);
    },

    // Merges a frame into its call's record, and says whether the call is on an artifact: a later frame
    // may leave its input out. A fresh tool_call for a finished id is a new call (agy reusing the id);
    // the finished record keeps its place under a key of its own.
    recordToolCall(up, isArtifact) {
      const id = up?.toolCallId;
      if (id == null) return isArtifact;
      let rec = state.toolCallRecords.get(id);
      if (rec && up.sessionUpdate === "tool_call" && isTerminalToolStatus(rec.status) && !isTerminalToolStatus(up.status)) {
        state.toolCallRecords = new Map([...state.toolCallRecords].map(([k, v]) => [k === id ? Symbol() : k, v]));
        rec = undefined;
      }
      rec ??= { startedAt: Date.now() };
      if (isArtifact) rec.artifact = true;
      if (typeof up.kind === "string" && up.kind) rec.kind = up.kind;
      if (typeof up.title === "string" && up.title) rec.title = up.title;
      if (typeof up.rawInput?.CommandLine === "string") rec.command = up.rawInput.CommandLine;
      if (Number.isInteger(up.rawOutput?.exit_code)) rec.exitCode = up.rawOutput.exit_code;
      // agy moves a command that outlasts WaitMsBeforeAsync to the background.
      if (rec.command !== undefined && isTerminalToolStatus(up.status) && !isTerminalToolStatus(rec.status)
        && Date.now() - rec.startedAt >= (up.rawInput?.WaitMsBeforeAsync ?? 0)) {
        state.severalMessages = true;
      }
      if (typeof up.status === "string"
        && (up.sessionUpdate === "tool_call" || isTerminalToolStatus(up.status) || !isTerminalToolStatus(rec.status))) {
        rec.status = up.status;
      }
      state.toolCallRecords.set(id, rec);
      return rec.artifact === true;
    },

    // A write's content arrives whole in rawInput.Content; Path is where agy saved it. An edit names
    // only the file, also when an earlier turn wrote it. Subfolders hold agy's scratch scripts and logs.
    /** @param {any} input @param {{ kind?: string, sessionId?: string }} [call] */
    recordArtifact(input, { kind, sessionId } = {}) {
      if (typeof input?.Path !== "string" || !input.Path) return false;
      const key = input.Path.replace(/\\/g, "/");
      const inBrain = !!sessionId && key.split("/").slice(-3, -1).join("/") === `brain/${sessionId}`;
      const meta = input.ArtifactMetadata;
      if (!meta || typeof meta !== "object") {
        if (kind !== "edit" || !inBrain) return false;
        if (!state.artifacts.has(key)) state.artifacts.set(key, { path: input.Path, inBrain });
        return true;
      }
      state.artifacts.set(key, {
        path: input.Path,
        inBrain,
        written: true,
        ...(typeof meta.Summary === "string" ? { summary: meta.Summary } : {}),
        ...(typeof input.Content === "string" ? { content: input.Content } : {}),
      });
      return true;
    },
  };
  return state;
}
