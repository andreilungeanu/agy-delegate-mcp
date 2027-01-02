import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { JsonRpcPeer } from "./jsonrpc.js";
import { createRequestRouter } from "./request-router.js";
import { resolveAcpSpawn } from "./spawn.js";
import { children, isChildAlive, spawnChild, stopChild } from "./proc.js";
import { VERSION } from "./version.js";
import { makeError } from "./errors.js";

const STDERR_CAP = 64 * 1024;
// How long an agent that closed its output may take to exit by itself, which tells the exit code.
const OUTPUT_CLOSED_MS = 1000;
// How long a graceful stop gives agy to exit by itself before the kill. agy took 200–400 ms.
export const GRACEFUL_STOP_MS = 2000;

// agy runs a command of its own wherever its name stands alone in a prompt, in a code block too, so /goal as
// a route's name loops the turn until agy calls the goal met. In backticks it is text (measured, agy 1.6.7).
const AGY_COMMAND = /(?<!\S)\/(?:goal|plan|grill-me|browser|schedule|learn|boost|teamwork|compact|swarm|run-workflow|usage|logout|agy-customizations|antigravity-guide)(?!\S)/g;

// Each phase lists the transitions it allows; any other is refused.
/** @typedef {"setup" | "running" | "cancelled-in-setup" | "cancelled" | "ended" | "exited"} WirePhase */
/** @typedef {"prompt" | "cancel" | "end" | "exit"} WireTransition */
/** @type {Record<WirePhase, Partial<Record<WireTransition, WirePhase>>>} */
const PHASES = {
  setup: { prompt: "running", cancel: "cancelled-in-setup", end: "ended", exit: "exited" },
  running: { cancel: "cancelled", end: "ended", exit: "exited" },
  "cancelled-in-setup": { exit: "exited" },
  cancelled: { exit: "exited" },
  ended: { exit: "exited" },
  exited: {},
};

// What a request the phase refuses throws; after a cancel before the prompt, with the cancel's reason.
/** @param {WirePhase} phase */
function wireClosed(phase) {
  return phase === "cancelled-in-setup"
    ? makeError("cancelled-in-setup", "cancelled before the prompt was sent")
    : makeError("wire-closed", `no prompt can go out: the wire is ${phase}`);
}

// Settlement order of prompt replies: a refused steer settles before the turn it targets, one agy
// took over settles after it. Attached at request time, so it records when the reply came.
let settleSeq = 0;
/** @returns {Promise<{ ok: true, value: any, seq: number } | { ok: false, error: any, seq: number }>} */
export function stampSettlement(promise) {
  return promise.then((value) => ({ ok: true, value, seq: ++settleSeq }), (error) => ({ ok: false, error, seq: ++settleSeq }));
}

// The whole of the (capped) stderr: why the agent died can sit anywhere in it.
/** @param {{ code: number | null, signal: string | null, stderr: string, outputClosed?: boolean }} info */
export function exitMessage({ code, signal, stderr, outputClosed }) {
  const how = outputClosed ? "closed its output and kept running" : `exited (code=${code}${signal ? `, signal=${signal}` : ""})`;
  return `agent ${how}${stderr ? `: ${stderr}` : ""}`;
}

export class AcpClient extends EventEmitter {
  /**
   * ask answers agy's questions and permission requests mid-turn, or resolves to nothing; without it agy ends its
   * turn on a question, and its requests are approved, as they are with approvals "always".
   * @param {{
   *   spawnSpec?: any, cwd?: string, additionalDirectories?: string[], registry?: import("./proc.js").ChildRegistry,
   *   approvals?: import("./request-router.js").Approvals,
   *   ask?: (asks: import("./live-runs.js").Ask[], context: { toolCallId?: string, turnOver: AbortSignal }) => Promise<import("./live-runs.js").Reply[] | undefined>,
   *   onAnswer?: (approval: import("./request-router.js").Approval, answer: import("./request-router.js").Answer, toolCallId?: any) => void,
   * }} [opts]
   */
  constructor({ spawnSpec, cwd, additionalDirectories = [], registry = children, approvals = "auto", ask, onAnswer } = {}) {
    super();
    this.approvals = approvals;
    this.ask = ask;
    this.onAnswer = onAnswer;
    this._asking = 0;
    // Aborted once the turn can take no answer.
    this._turnOver = new AbortController();
    this.spawnSpec = spawnSpec || resolveAcpSpawn();
    // What agy's local server asks of a request; without one given, agy makes up its own.
    this.serverToken = randomUUID();
    this.registry = registry;
    /** @type {any} */
    this._child = null;
    // agy treats its process directory as part of the workspace: started elsewhere, it ran git
    // status there (measured, agy 1.5.14).
    this.cwd = cwd;
    this._roots = additionalDirectories.length ? { additionalDirectories } : {};
    // The stderr tail an exit error quotes; not counted as activity.
    this.stderrBuffer = "";
    /** @type {Promise<boolean> | null} */
    this._stopping = null;
    // Sessions opened on this process, which a graceful stop closes.
    /** @type {Set<string>} */
    this._sessions = new Set();
    /** @type {WirePhase} */
    this._phase = "setup";
    /** @type {Promise<any>[]} */
    this._steers = [];
  }

  get child() { return this._child; }

  async start() {
    const { command, args, options } = this.spawnSpec;
    const env = { ...(options?.env ?? process.env), ANTIGRAVITY_SERVER_CSRF_TOKEN: this.serverToken };
    const child = spawnChild(command, args, { ...options, env }, { cwd: this.cwd, stdio: ["pipe", "pipe", "pipe"] }, this.registry);
    if (!child) {
      throw makeError("spawn-failed", `Failed to spawn agent (${command}): not found on PATH. Install the Antigravity CLI (agy) and sign in by running agy once.`);
    }
    this._child = child;
    this.stderrBuffer = "";
    // Keeps a UTF-8 character split across reads whole.
    const stderrDecoder = new StringDecoder("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderrBuffer = (this.stderrBuffer + stderrDecoder.write(chunk)).slice(-STDERR_CAP);
    });
    this.child.stderr.on("error", () => {});
    // A write after the agent is gone raises 'error' on stdin. Unhandled, an error on either takes down
    // the server.
    this.child.stdin.on("error", () => {});
    this.child.stdout.on("error", () => {});
    // Both 'exit' and 'close' land here; the transition the first one takes refuses the second.
    const emitExit = (code, signal, outputClosed = false) => {
      if (!this._advance("exit")) return;
      const info = { code, signal, stderr: this.stderrBuffer, outputClosed };
      // exit + rejectAllPending both settle the same Promise.race; second rejection is intentional.
      this.peer?.rejectAllPending(makeError("agent-exit", exitMessage(info)));
      this.emit("exit", info);
    };
    this.child.once("exit", emitExit);
    this.child.once("close", emitExit);
    // No reply can come once stdout is closed, so an agent that stays running then counts as gone. A
    // stop closes it too, and settles what is pending itself.
    this.child.stdout.once("close", () => {
      setTimeout(() => { if (!this._stopping) emitExit(null, null, true); }, OUTPUT_CLOSED_MS).unref();
    });
    this.router = null;
    this.peer = new JsonRpcPeer(this.child.stdout, this.child.stdin, {
      onNotification: (method, params) => {
        if (method === "session/update") this.emit("update", params);
      },
      // Caught: an unobserved rejection would exit the process. Promise.resolve covers a sync router.
      onRequest: (id, method, params) => {
        if (this.router) Promise.resolve(this.router(id, method, params)).catch(() => {});
      },
      onActivity: () => this.emit("activity"),
    });
    this.router = createRequestRouter({
      respond: (id, r) => this.peer.respond(id, r),
      respondError: (id, c, m) => this.peer.respondError(id, c, m),
      // Read at each request: what the session offers can change it.
      approvals: () => this.approvals,
      onAnswer: this.onAnswer,
      turnOver: this._turnOver.signal,
      ask: this.ask && (async (asks, context) => {
        this._asking += 1;
        try { return await this.ask?.(asks, { ...context, turnOver: this._turnOver.signal }); } finally { this._asking -= 1; }
      }),
    });
    return /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
      this.child.once("error", (e) => {
        const err = makeError("spawn-failed", `Failed to spawn agent (${command}): ${e.message}. Install the Antigravity CLI (agy) and sign in by running agy once.`);
        reject(err);
      });
      this.child.once("spawn", () => resolve());
    }));
  }

  // The capabilities say whether agy takes images and closes sessions.
  async initialize() {
    const res = await this._setup("initialize", { protocolVersion: 1, clientInfo: { name: "agy-delegate-mcp", version: VERSION }, clientCapabilities: this.ask ? { elicitation: { form: {} } } : {} });
    this.agentCapabilities = res?.agentCapabilities;
    return res;
  }
  _captureSession(res) {
    this.sessionModels = res?.models;
    this.sessionModes = res?.modes;
    this.configOptions = res?.configOptions;
    // _meta.antigravity.tier names the account's plan; doctor reports it.
    this.sessionMeta = res?._meta;
    return res;
  }
  /** @param {string} cwd */
  async newSession(cwd) {
    const res = this._captureSession(await this._setup("session/new", { cwd, ...this._roots, mcpServers: [] }));
    if (typeof res?.sessionId === "string") this._sessions.add(res.sessionId);
    return res;
  }
  // resume reopens a session without replaying it, and rejects an id agy has never seen.
  async resumeSession(sessionId, cwd) {
    const res = this._captureSession(await this._setup("session/resume", { sessionId, cwd, ...this._roots, mcpServers: [] }));
    this._sessions.add(sessionId);
    return res;
  }
  // One page, filtered by cwd when given. agy leaves out other apps' sessions and unresumed -p runs.
  listSessions(params = {}) { return this._setup("session/list", params); }
  setConfigOption(sessionId, configId, value) { return this._setup("session/set_config_option", { sessionId, configId, value: String(value) }); } // configId, not optionId; ACP wants a string value
  setMode(sessionId, modeId) { return this._setup("session/set_mode", { sessionId, modeId }); }
  // Every request before the task prompt. A reply that lands once setup ended, at a cancel or a
  // failed delegation, is refused too, so no setup step runs on from it.
  async _setup(method, params) {
    if (this._phase !== "setup") throw wireClosed(this._phase);
    const reply = await this.peer.request(method, params);
    if (this._phase !== "setup") throw wireClosed(this._phase);
    return reply;
  }
  get phase() { return this._phase; }

  /** @param {WireTransition} transition @returns {WirePhase | undefined} */
  _advance(transition) {
    const next = PHASES[this._phase][transition];
    if (next) this._phase = next;
    if (next && next !== "running") this._turnOver.abort();
    return next;
  }

  // Every prompt on the wire goes through here, the task prompt and each steer alike.
  prompt(sessionId, blocks) {
    if (this._phase !== "setup" && this._phase !== "running") throw wireClosed(this._phase);
    const prompt = blocks.map((b) => (b.type === "text" ? { ...b, text: b.text.replace(AGY_COMMAND, "`$&`") } : b));
    return this.peer.request("session/prompt", { sessionId, prompt });
  }
  // The task prompt, and the only way into the running phase: the prompt goes on the wire and the
  // steer window opens in this one synchronous call, so no caller can order them the other way.
  // steerPrefix goes ahead of each steer, as ask mode's instruction goes ahead of the spec.
  /** @param {string} sessionId @param {any[]} blocks @param {{ steerPrefix?: string }} [opts] */
  sendTaskPrompt(sessionId, blocks, { steerPrefix } = {}) {
    if (!this._advance("prompt")) throw wireClosed(this._phase);
    this._steerPrefix = steerPrefix;
    return stampSettlement(this.prompt(sessionId, blocks));
  }
  // The turn is decided: agy's reply to a steer accepted from here on would reach nobody.
  endTurn() { this._advance("end"); }
  // agy takes a session/prompt sent mid-turn as a redirect: the one in flight settles at once with
  // end_turn, this one when the redirected turn ends (measured, agy 1.5.14).
  /** @returns {"steered" | "waiting" | "not-ready" | "not-running"} */
  steer(sessionId, text) {
    if (this._phase === "setup") return "not-ready";
    if (this._phase !== "running" || !this.peer) return "not-running";
    // agy refuses a prompt while its question is open (measured, agy 1.6.7).
    if (this._asking > 0) return "waiting";
    const body = this._steerPrefix ? `${this._steerPrefix}\n\n${text}` : text;
    // Stamped, so it never rejects unobserved.
    this._steers.push(stampSettlement(this.prompt(sessionId, [{ type: "text", text: body }])));
    this.emit("steer");
    return "steered";
  }
  hasSteer() { return this._steers.length > 0; }
  takeSteer() { return this._steers.shift(); }
  // Before the prompt nothing runs that agy could finish, so the supervisor ends the delegation at
  // once, whatever setup is awaiting.
  cancel(sessionId) {
    if (this._advance("cancel") === "cancelled-in-setup") this.emit("cancelled-in-setup");
    this.peer.notify("session/cancel", { sessionId });
    return Promise.resolve();
  }

  getTranscript(n) { return this.peer ? this.peer.formatLog(n) : ""; }

  // One stop per client, which every caller joins. graceMs > 0 first closes the sessions and stdin
  // and waits that long: agy then exits 0 in 200–400 ms with its database closed, where a kill leaves
  // -shm and -wal files (measured, agy 1.5.14).
  /** @param {{ graceMs?: number }} [opts] */
  stop({ graceMs = 0 } = {}) {
    this._stopping ??= this._teardown(graceMs);
    return this._stopping;
  }

  // session/close stops background commands and subagents a cancel leaves running (agy 1.5.10
  // changelog); stdin EOF then ends agy. Bounded by graceMs.
  async _closeGracefully(child, graceMs) {
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    const deadline = new Promise((resolve) => { timer = setTimeout(resolve, graceMs); });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    try {
      if (this.agentCapabilities?.sessionCapabilities?.close && this.peer) {
        const closes = [...this._sessions].map((sessionId) => this.peer.request("session/close", { sessionId }).catch(() => {}));
        await Promise.race([Promise.all(closes), deadline, exited]);
      }
      try { child.stdin.end(); } catch {}
      await Promise.race([deadline, exited]);
    } finally {
      clearTimeout(timer);
    }
  }

  async _teardown(graceMs) {
    const child = this._child;
    if (!child) {
      try { this.peer?.close(); } catch {}
      return true;
    }
    if (graceMs > 0 && isChildAlive(child)) await this._closeGracefully(child, graceMs);
    const observed = await stopChild(child);
    // On an exit, emitExit rejects pending RPCs with stderr; rejecting here first would lose it.
    if (isChildAlive(child)) {
      try { this.peer?.rejectAllPending(makeError("agent-exit", "agent process did not exit after stop")); } catch {}
    }
    try { this.peer?.close(); } catch {}
    return observed;
  }
}
