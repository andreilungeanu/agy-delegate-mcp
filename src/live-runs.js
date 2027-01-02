import { randomInt } from "node:crypto";
import { makeError } from "./errors.js";

// What agy asks within this goes back together.
const GATHER_MS = 300;
// The caller may be waiting for its user.
const WAIT_MS = 25 * 60 * 1000;
const RETAIN_MS = 60 * 60 * 1000;

/** @typedef {import("./question-form.js").Question | import("./request-router.js").Approval} Ask */
/** @typedef {{ id: string, answer?: string, allow?: boolean }} Reply */
// One request of the agent's, which can hold several questions. Resolves to a reply for each ask, or
// to nothing when none came: nobody replied in time, or the turn is over.
/** @typedef {(asks: Ask[], context: { said?: string, turnOver?: AbortSignal }) => Promise<Reply[] | undefined>} AskCaller */
/** @typedef {{ signal?: AbortSignal, onProgress: (message: string) => void, onPromptSent?: (...sent: any[]) => void, onTurnEnd?: () => void }} Call */
/**
 * @typedef {{
 *   ac: AbortController, call?: Call, end?: (result: any) => void, sent?: any[], ended?: boolean, result?: any, expired: boolean,
 *   open: Set<{ asks: Map<string, Ask>, said?: string, shown: boolean, resolve: (replies?: Reply[]) => void }>,
 *   handedBack: Set<string>,
 *   gathering?: NodeJS.Timeout, waiting?: NodeJS.Timeout,
 * }} Run
 */

/**
 * One agy turn can outlive the call that started it: a call ends when the turn does or when agy
 * asks something, and the next call replies and takes the turn on from there.
 * @param {{ waitMs?: number, gatherMs?: number, askCount?: number }} [opts]
 */
export function createLiveRuns({ waitMs = WAIT_MS, gatherMs = GATHER_MS, askCount = randomInt(1e6) } = {}) {
  // Each run a call has left: one that asked, until its result is handed over. Two can be on one session.
  /** @type {Set<Run>} */
  const left = new Set();
  /** @param {string | undefined} sessionId */
  const leftOn = (sessionId) => [...left].filter((run) => run.sent?.[0] === sessionId);
  /** @param {Run} run @param {any} request @param {Reply[]} [replies] */
  const close = (run, request, replies) => { if (run.open.delete(request)) request.resolve(replies); };

  // False once its asks have closed, which is before the stopped turn has its result.
  /** @param {Run} run */
  const waits = (run) => [...run.open].some((request) => request.shown);

  // Nobody replied: what is open goes unanswered, as does all agy asks until a call follows again.
  /** @param {Run} run */
  const expire = (run) => {
    run.expired = true;
    for (const request of [...run.open]) close(run, request);
  };

  /** @param {Run} run */
  const handBack = (run) => {
    run.gathering = undefined;
    if (!run.end || run.result || run.open.size === 0) return;
    const sessionId = run.sent?.[0];
    const asks = [], said = [];
    for (const request of run.open) {
      request.shown = true;
      if (request.said?.trim()) said.push(request.said.trim());
      for (const [id, ask] of request.asks) asks.push({ id, ...ask });
    }
    for (const { id } of asks) run.handedBack.add(id);
    left.add(run);
    run.waiting = setTimeout(() => expire(run), waitMs);
    run.waiting.unref?.();
    const out = { status: "waiting", sessionId, asks, ...(said.length ? { result: [...new Set(said)].join("\n\n") } : {}) };
    run.end({ content: [{ type: "text", text: JSON.stringify(out) }] });
  };

  // Ends the call that follows the run once there is something to return.
  /** @param {Run} run */
  const settle = (run) => {
    if (!run.end) return;
    if (run.result) {
      left.delete(run);
      return run.end(run.result);
    }
    if (run.open.size) run.gathering ??= setTimeout(() => handBack(run), gatherMs);
  };

  /** @param {Run} run @param {Call} call @returns {Promise<any>} */
  const follow = (run, call) => new Promise((resolve) => {
    const stop = () => run.ac.abort();
    if (call.signal?.aborted) stop();
    else call.signal?.addEventListener("abort", stop, { once: true });
    clearTimeout(run.waiting);
    run.expired = false;
    run.call = call;
    if (run.ended) call.onTurnEnd?.();
    run.end = (result) => {
      call.signal?.removeEventListener("abort", stop);
      run.call = run.end = undefined;
      resolve(result);
    };
    settle(run);
    // The prompt is long out, so a call that runs as a task can be answered with it now.
    if (run.end && run.sent) call.onPromptSent?.(...run.sent);
  });

  return {
    // work runs the whole turn and settles with its result, a failure included.
    /** @param {(over: Call & { signal: AbortSignal, ask: AskCaller }) => Promise<any>} work @param {Call} call */
    start(work, call) {
      /** @type {Run} */
      const run = { ac: new AbortController(), open: new Set(), handedBack: new Set(), expired: false };
      const followed = follow(run, call);
      work({
        signal: run.ac.signal,
        onProgress: (message) => run.call?.onProgress(message),
        onPromptSent: (...sent) => { run.sent = sent; run.call?.onPromptSent?.(...sent); },
        onTurnEnd: () => { run.ended = true; run.call?.onTurnEnd?.(); },
        ask: (asks, { said, turnOver }) => new Promise((resolve) => {
          if (run.expired || turnOver?.aborted) return resolve(undefined);
          // Counted on, and by a new server from elsewhere, so a late reply cannot land on another turn's question or action.
          const ids = asks.map((ask) => `${"question" in ask ? "q" : "a"}${++askCount}`);
          const request = { asks: new Map(asks.map((ask, i) => [ids[i], ask])), said, shown: false, resolve };
          run.open.add(request);
          turnOver?.addEventListener("abort", () => close(run, request), { once: true });
          settle(run);
        }),
      }).then((result) => {
        run.result = result;
        clearTimeout(run.waiting);
        // Nobody follows: the result stays for a late reply.
        if (!run.end) setTimeout(() => left.delete(run), RETAIN_MS).unref?.();
        settle(run);
      });
      return followed;
    },

    // True while the session's turn is open and no call follows it.
    /** @param {string | undefined} sessionId */
    isLeft(sessionId) {
      return sessionId !== undefined && leftOn(sessionId).some((run) => !run.end && !run.result);
    },

    // Every ask that was handed back needs its reply, so agy never takes silence for an answer.
    /** @param {string} sessionId @param {Reply[]} replies @param {Call} call */
    async reply(sessionId, replies, call) {
      const runs = leftOn(sessionId);
      // An id names its run, also one that has closed since.
      const run = runs.find(({ handedBack }) => replies.some(({ id }) => handedBack.has(id)))
        ?? runs.find(waits) ?? runs.find((left) => !left.end && !left.result) ?? runs.at(-1);
      if (!run || run.end) {
        throw makeError("not-waiting", run
          ? `session ${sessionId} is already working on the last reply; its result comes back in that call.`
          : `nothing is waiting for a reply on session ${sessionId}. Continue it with delegate and resumeSessionId.`);
      }
      if (!waits(run) && !replies.some(({ id }) => run.handedBack.has(id))) {
        const kept = runs.filter((left) => !left.end && !waits(left)).flatMap(({ handedBack }) => [...handedBack]);
        throw makeError("invalid-replies", `${replies.map(({ id }) => `${id} is not open`).join("; ") || "replies is empty"}. The turn ended; reply to ${kept.join(" or ")} for its result.`);
      }
      const shown = [...run.open].filter((request) => request.shown);
      if (shown.length) {
        const byId = new Map(replies.map((reply) => [reply.id, reply]));
        const asks = new Map(shown.flatMap((request) => [...request.asks]));
        const wrong = [...asks].flatMap(([id, ask]) => {
          const reply = byId.get(id);
          if ("question" in ask) return !reply?.answer?.trim() ? [`${id} needs answer`] : reply.allow === undefined ? [] : [`${id} takes no allow`];
          if (typeof reply?.allow !== "boolean") return [`${id} needs allow`];
          // agy gets no text with an approval; dropped unsaid, a condition would be lost.
          return reply.answer?.trim() ? [`${id} takes no answer`] : [];
        });
        for (const id of byId.keys()) if (!asks.has(id)) wrong.push(`${id} is not open`);
        if (byId.size !== replies.length) wrong.push("an id has more than one reply");
        if (wrong.length) throw makeError("invalid-replies", `${wrong.join("; ")}. Nothing was sent to agy; reply again.`);
        for (const request of shown) close(run, request, [...request.asks.keys()].map((id) => /** @type {Reply} */ (byId.get(id))));
      }
      return follow(run, call);
    },
  };
}
