import process from "node:process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { AcpClient, stampSettlement } from "../../src/acp-client.js";
import { runDelegate as rawRunDelegate } from "../../src/delegate.js";
import { delegateFailureShape, delegateOutputShape } from "../output-shapes.js";

// Every result this suite produces is parsed against a strict copy of delegateOutputShape.
// Nothing else checks it: the shape is not declared to hosts, so a field added here but
// forgotten there would drift undocumented and no other test would notice.
export const strictOutput = z.object(delegateOutputShape).strict();
const strictFailure = z.object(delegateFailureShape).strict();
// Short background waits by default: a replayed turn that leaves a tool running would otherwise
// wait out the real 10 min. Tests of the wait itself pass their own values.
export const runDelegate = async (opts) => {
  const out = await rawRunDelegate({ backgroundWaitMs: 300, backgroundSettleMs: 20, backgroundContinueMs: 300, ...opts })
    .catch((err) => { if (err?.details) strictFailure.parse(err.details); throw err; });
  strictOutput.parse(out);
  return out;
};

// A stub agent that completes an empty turn. Every stub factory starts from this and
// overwrites only the methods its test exercises, so the ACP surface is declared once:
// adding a method to AcpClient means editing one place, not every stub.
export function stubClient(sessionId = "sess") {
  const client = new EventEmitter();
  client.start = async () => {};
  client.initialize = async () => {};
  client.newSession = async () => ({ sessionId });
  client.resumeSession = async () => ({ sessionId });
  client.listSessions = async () => ({ sessions: [] });
  client.setConfigOption = async () => {};
  client.setMode = async () => {};
  client.prompt = async () => ({ stopReason: "end_turn" });
  // The stubs script the turn by replacing prompt, so the task prompt is dispatched through it.
  client.sendTaskPrompt = (sid, blocks) => stampSettlement(client.prompt(sid, blocks));
  client.endTurn = () => {};
  client.getTranscript = () => "";
  client.stop = () => {};
  return client;
}

export function thinkingFactory() {
  return () => {
    const client = stubClient("sess-think");
    client.prompt = async () => {
      client.emit("update", { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "SECRET-THOUGHT: planning" } } });
      client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit File", kind: "edit", status: "pending" } });
      client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } });
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } });
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

export function fakeFactory() {
  return new AcpClient({
    spawnSpec: {
      command: process.execPath,
      args: [fileURLToPath(new URL("./fake-acp.js", import.meta.url))],
      options: { shell: false },
    },
  });
}

// The fake agent behind a wire tap: each request the client puts on the wire goes through
// tap(method, params, send), and send() is the real request.
export function tappedFactory(tap) {
  const client = fakeFactory();
  const start = client.start.bind(client);
  client.start = async (...args) => {
    await start(...args);
    const request = client.peer.request.bind(client.peer);
    client.peer.request = (method, params) => tap(method, params, () => request(method, params));
  };
  return client;
}

// The fake agent failing its first session/new requests, with each request counted off the wire.
export function startupRaceFactory(sent, failures) {
  const client = new AcpClient({
    spawnSpec: {
      command: process.execPath,
      args: [fileURLToPath(new URL("./fake-acp.js", import.meta.url))],
      options: { shell: false, env: { ...process.env, FAKE_ACP_NEW_SESSION_FAILURES: failures } },
    },
  });
  const start = client.start.bind(client);
  client.start = async (...args) => {
    await start(...args);
    const request = client.peer.request.bind(client.peer);
    client.peer.request = (method, params) => { sent.push(method); return request(method, params); };
  };
  return client;
}

export function rpcError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export const replayFactory = (updates) => () => {
  const client = stubClient("sess-replay");
  client.prompt = async () => {
    for (const update of updates) client.emit("update", { update });
    return { stopReason: "end_turn" };
  };
  return client;
};

// agy 1.6.7 gives each reply a messageId of its own, step-1, step-3 and so on.
export const msgChunk = (text, messageId) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text }, ...(messageId ? { messageId } : {}) });

export const toolCall = (toolCallId, status = "pending") => ({ sessionUpdate: "tool_call", toolCallId, title: "tool", status });
export const toolUpdate = (toolCallId, status) => ({ sessionUpdate: "tool_call_update", toolCallId, status });

export async function replayResult(updates) {
  return runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: replayFactory(updates),
  });
}

// Frames as agy 1.5.14 sends them (docs/captures): run_command carries CommandLine in rawInput and
// exit_code in rawOutput, and a non-zero exit still finishes as completed.
export const runCommand = (id, command, status = "in_progress", exitCode) => ({
  sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update", toolCallId: id, name: "run_command",
  kind: "execute", status, title: command, rawInput: { CommandLine: command, WaitMsBeforeAsync: 5000 },
  ...(exitCode !== undefined ? { rawOutput: { output: `Command exited with code ${exitCode}.`, exit_code: exitCode } } : {}),
});

export function promptTextFactory(track) {
  return () => {
    const client = fakeFactory();
    const origPrompt = client.prompt.bind(client);
    client.prompt = async (sessionId, blocks) => {
      track.blocks = blocks;
      track.promptText = blocks.find((b) => b.type === "text")?.text;
      return origPrompt(sessionId, blocks);
    };
    return client;
  };
}

// agy's session options, shaped like session/new on 1.5.13: base model ids under "model", the
// thinking level under "thought_level" (category thought_level), each model with its own levels.
export const AGY_LEVELS = { "gemini-4-neon": ["low", "medium", "high", "xhigh"], "gemini-3.8-flash": ["low", "medium", "high"], "claude-sonnet-5-5": ["low", "medium", "high"], "gemini-helium": ["low", "medium", "high", "xhigh"] };
export function agyOptions(model, thought, mode = "default", models = Object.keys(AGY_LEVELS)) {
  return [
    { id: "model", name: "Model", category: "model", currentValue: model, options: models.map((value) => ({ value })) },
    { id: "thought_level", name: "Thinking Level", category: "thought_level", currentValue: thought, options: (AGY_LEVELS[model] || ["high"]).map((value) => ({ value })) },
    { id: "mode", name: "Mode", category: "mode", currentValue: mode, options: ["default", "accept-edits", "auto", "plan"].map((value) => ({ value })) },
  ];
}

// Records every config, mode and prompt call. Each set echoes the full option list the way agy
// does, and a thinking level the model does not offer is refused with agy's -32602.
export function modelOptionsFactory(models = Object.keys(AGY_LEVELS), { opened = "gemini-4-neon", thought = "high", calls = [] } = {}) {
  return () => {
    const client = stubClient("sess-models");
    let model = opened, level = thought;
    client.newSession = async () => {
      client.configOptions = agyOptions(model, level, "default", models);
      return { sessionId: "sess-models" };
    };
    client.setConfigOption = async (_sid, configId, value) => {
      calls.push(["config", configId, value]);
      if (configId === "model") { model = value; if (!(AGY_LEVELS[model] || []).includes(level)) level = "high"; }
      if (configId === "thought_level") {
        if (!(AGY_LEVELS[model] || []).includes(value)) throw rpcError(-32602, `Thinking level "${value}" is not offered for model "${model}"`);
        level = value;
      }
      return { configOptions: agyOptions(model, level, "default", models) };
    };
    client.setMode = async (_sid, modeId) => { calls.push(["mode", modeId]); };
    client.prompt = async (_sid, blocks) => {
      calls.push(["prompt", blocks[0].text]);
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "ok" } } });
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

// Frames as agy 1.6.7 sends them for a dev server followed by a second command.
export const startDaemon = (id, command) => ({ ...runCommand(id, command), rawInput: { CommandLine: command, IsDaemon: true, WaitMsBeforeAsync: 1000 } });

// A stub whose steers are answered as the test says.
export function steeredStub(sessionId) {
  const client = stubClient(sessionId);
  const steers = [];
  client.hasSteer = () => steers.length > 0;
  client.takeSteer = () => steers.shift();
  client.queueSteer = (reply) => { client.emit("steer"); steers.push(stampSettlement(reply)); };
  client.failSteer = (code, ms) => client.queueSteer(new Promise((_, reject) => {
    setTimeout(() => reject(Object.assign(new Error("steer failed"), { code })), ms);
  }));
  return client;
}
