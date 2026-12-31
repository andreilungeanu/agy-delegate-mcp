import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import { InMemoryTransport, CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createChildRegistry } from "../src/proc.js";
import { runDelegate as realRunDelegate } from "../src/delegate.js";
import { buildServer } from "../src/server.js";
import { TASKS_EXTENSION, createTaskStore } from "../src/tasks.js";
import { payload, stubClientFactory, connectEra } from "./fixtures/server-helpers.js";

// Agents started through realOver. Closing a raw connection kills any still running, so a failed
// assertion cannot leave a hung agent holding the test process open. Handles, not pids: Windows gives
// a dead process's pid to a new one within seconds.
const agents = [];

// A 2026-07-28 host in raw JSON-RPC: the SDK client fails a call answered with a task.
async function connectRaw(serverOpts) {
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const served = serveStdio(({ era }) => buildServer({ ...serverOpts, era }), { transport: serverTransport });
  const replies = new Map();
  const progress = [];
  let nextId = 0;
  clientTransport.onmessage = (m) => {
    if (m.id != null && replies.has(m.id)) { replies.get(m.id)(m); replies.delete(m.id); }
    else if (m.method === "notifications/progress") progress.push(m.params);
  };
  await clientTransport.start();
  const send = (method, params = {}, { tasks = true } = {}) => {
    const id = ++nextId;
    const reply = new Promise((resolve) => replies.set(id, resolve));
    clientTransport.send({ jsonrpc: "2.0", id, method, params: { ...params, _meta: {
      ...params._meta,
      [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
      [CLIENT_CAPABILITIES_META_KEY]: { extensions: tasks ? { [TASKS_EXTENSION]: {} } : {} },
      [CLIENT_INFO_META_KEY]: { name: "raw-host", version: "1" },
    } } });
    return { id, reply };
  };
  await send("server/discover").reply;
  return {
    send,
    progress,
    call: (args = {}, { progressToken, tasks } = {}) => send("tools/call", {
      name: "delegate",
      arguments: { workspace: process.cwd(), spec: "x", ...args },
      ...(progressToken != null ? { _meta: { progressToken } } : {}),
    }, { tasks }),
    cancelRequest: (requestId) => clientTransport.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId, reason: "test" } }),
    close: async () => {
      await clientTransport.close();
      await served.close();
      for (const child of agents.splice(0)) child.kill("SIGKILL");
    },
  };
}

async function waitForTask(raw, taskId, done = (t) => t.status !== "working", timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { result, error } = await raw.send("tasks/get", { taskId }).reply;
    if (error) throw new Error(`tasks/get ${taskId}: ${JSON.stringify(error)}`);
    if (done(result)) return result;
    if (Date.now() > deadline) throw new Error(`task ${taskId} still ${result.status}: ${result.statusMessage}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; } };
async function waitUntil(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  return check();
}

// The real runDelegate over a fixture process, recording each agent's pid.
function realOver(stubFile, extra = {}, pids = [], registry = undefined) {
  return (opts) => realRunDelegate({
    ...opts,
    handshakeMs: 10000,
    backgroundWaitMs: 300, backgroundSettleMs: 20, backgroundContinueMs: 300,
    ...extra,
    clientFactory: (o) => {
      const client = stubClientFactory(stubFile, registry)(o);
      const start = client.start.bind(client);
      client.start = async () => { const r = await start(); pids.push(client.child.pid); agents.push(client.child); return r; };
      return client;
    },
  });
}

test("a 2026-07-28 connection advertises the tasks extension and a 2025-era one does not", async () => {
  const raw = await connectRaw({});
  try {
    const { result } = await raw.send("server/discover").reply;
    assert.deepEqual(result.capabilities.extensions?.[TASKS_EXTENSION], {});
  } finally {
    await raw.close();
  }
  const { client, close } = await connectEra(undefined, {});
  try {
    assert.equal(client.getServerCapabilities()?.extensions, undefined);
  } finally {
    await close();
  }
});

test("delegate answers a request listing the tasks extension with a task whose result matches a blocking call", async () => {
  const raw = await connectRaw({ runDelegate: realOver("fake-acp.js"), tasks: createTaskStore() });
  try {
    const answers = await Promise.all([raw.call().reply, raw.call().reply]);
    for (const { result } of answers) {
      assert.equal(result.resultType, "task");
      assert.match(result.taskId, /^[\x21-\x7e]{1,128}$/);
      assert.equal(result.status, "working");
      assert.equal(result.statusMessage, "session ready: sess-1");
      assert.equal(result.ttlMs, null);
      assert.equal(result.pollIntervalMs, 3000);
    }
    assert.notEqual(answers[0].result.taskId, answers[1].result.taskId);
    const blocking = await raw.call({}, { tasks: false }).reply;
    assert.equal(blocking.result.resultType, "complete");
    for (const { result } of answers) {
      const done = await waitForTask(raw, result.taskId);
      assert.equal(done.status, "completed");
      assert.deepEqual(done.result.content, blocking.result.content);
      assert.equal(typeof done.ttlMs, "number");
    }
  } finally {
    await raw.close();
  }
});

test("a task's progress goes to the request until the task is answered, then to its statusMessage", async () => {
  const raw = await connectRaw({ runDelegate: realOver("streaming-stub.js", { heartbeatMs: 100 }), tasks: createTaskStore() });
  try {
    const { result } = await raw.call({}, { progressToken: "tok" }).reply;
    assert.equal(result.resultType, "task");
    const beat = await waitForTask(raw, result.taskId, (t) => /^still working — /.test(t.statusMessage ?? ""));
    assert.equal(beat.status, "working");
    await waitForTask(raw, result.taskId);
    assert.deepEqual(raw.progress.filter((p) => p.progressToken === "tok").map((p) => p.message), ["session ready: sess-stream"]);
  } finally {
    await raw.close();
  }
});

test("cancelling a task request before its prompt is sent stops the agent and answers nothing", async () => {
  const pids = [];
  const raw = await connectRaw({ runDelegate: realOver("session-then-hang-stub.js", { handshakeMs: 30000 }, pids), tasks: createTaskStore() });
  try {
    const call = raw.call({}, { progressToken: "setup" });
    // The stub answers session/new, then nothing: the delegation is past spawn but short of its prompt.
    assert.ok(await waitUntil(() => raw.progress.some((p) => p.message === "session ready: sess-half-open")), "the session should open");
    raw.cancelRequest(call.id);
    assert.ok(await waitUntil(() => !isAlive(pids[0])), "the agent must be stopped");
    const answered = await Promise.race([call.reply.then(() => true), new Promise((r) => setTimeout(() => r(false), 300))]);
    assert.equal(answered, false);
  } finally {
    await raw.close();
  }
});

test("an argument the agent rejects before the prompt comes back at once, not as a task", async () => {
  const raw = await connectRaw({ runDelegate: realOver("fake-acp.js"), tasks: createTaskStore() });
  try {
    const { result } = await raw.call({ model: "no-such-model" }).reply;
    assert.equal(result.resultType, "complete");
    assert.equal(result.isError, true);
  } finally {
    await raw.close();
  }
});

// The run's own error, "delegate failed [aborted]: …", replaced the hint once the run settled: a
// reason no blocking call ever returns, which the failure table does not list.
test("tasks/cancel stops the agent and leaves the task cancelled with a resume hint", async () => {
  const pids = [];
  const tasks = createTaskStore();
  const finish = tasks.finish;
  const settled = new Promise((resolve) => { tasks.finish = (...args) => { finish(...args); resolve(undefined); }; });
  const raw = await connectRaw({ runDelegate: realOver("escalation-stub.js", {}, pids), tasks });
  try {
    const { result } = await raw.call().reply;
    assert.equal(result.resultType, "task");
    assert.equal((await raw.send("tasks/update", { taskId: result.taskId, inputResponses: { q: { action: "accept" } } }).reply).error, undefined);
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      const { error } = await raw.send(method, { taskId: result.taskId }, { tasks: false }).reply;
      assert.equal(error?.code, -32021, `${method} from a request without the extension`);
    }
    const ack = await raw.send("tasks/cancel", { taskId: result.taskId }).reply;
    assert.equal(ack.error, undefined);
    const cancelled = (await raw.send("tasks/get", { taskId: result.taskId }).reply).result;
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.statusMessage, "cancelled; resume with resumeSessionId sess-escalate");
    assert.equal(typeof cancelled.ttlMs, "number");
    assert.ok(await waitUntil(() => !isAlive(pids[0])), "the agent must be stopped");
    await settled;
    const ended = (await raw.send("tasks/get", { taskId: result.taskId }).reply).result;
    assert.equal(ended.status, "cancelled");
    assert.equal(ended.statusMessage, "cancelled; resume with resumeSessionId sess-escalate");
    assert.equal(ended.ttlMs, cancelled.ttlMs);
    await raw.send("tasks/cancel", { taskId: result.taskId }).reply;
    assert.equal((await raw.send("tasks/get", { taskId: result.taskId }).reply).result.status, "cancelled");
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      const { error } = await raw.send(method, { taskId: "no-such-task" }).reply;
      assert.equal(error?.code, -32602, method);
    }
  } finally {
    await raw.close();
  }
});

test("tasks/cancel stops only its own task when two run on one session", async () => {
  const pids = [];
  const raw = await connectRaw({ runDelegate: realOver("escalation-stub.js", {}, pids), tasks: createTaskStore() });
  try {
    const [a, b] = await Promise.all([raw.call().reply, raw.call().reply]);
    await raw.send("tasks/cancel", { taskId: a.result.taskId }).reply;
    assert.ok(await waitUntil(() => pids.filter(isAlive).length === 1), "the cancelled task's agent must stop");
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(pids.filter(isAlive).length, 1, "the other task's agent must keep running");
    assert.equal((await raw.send("tasks/get", { taskId: b.result.taskId }).reply).result.status, "working");
    await raw.send("tasks/cancel", { taskId: b.result.taskId }).reply;
    assert.ok(await waitUntil(() => pids.every((pid) => !isAlive(pid))));
  } finally {
    await raw.close();
  }
});

test("the shutdown stops the agent of a task already answered", async () => {
  const pids = [];
  const registry = createChildRegistry();
  const raw = await connectRaw({ runDelegate: realOver("escalation-stub.js", {}, pids, registry), tasks: createTaskStore() });
  try {
    const { result } = await raw.call().reply;
    assert.equal(result.resultType, "task");
    await registry.stopAll();
    assert.ok(await waitUntil(() => !isAlive(pids[0])), "the task's agent outlived the shutdown");
  } finally {
    await raw.close();
  }
});

test("a delegation that fails after its prompt completes its task with the error result", async () => {
  const runDelegate = async ({ onSessionReady, onPromptSent }) => {
    onSessionReady("sess-fail", { cancel: async () => {}, stop: () => true });
    onPromptSent("sess-fail");
    await new Promise((r) => setTimeout(r, 50));
    throw Object.assign(new Error("agent died"), { reason: "agent-exit" });
  };
  const raw = await connectRaw({ runDelegate, tasks: createTaskStore() });
  try {
    const { result } = await raw.call().reply;
    const done = await waitForTask(raw, result.taskId);
    assert.equal(done.status, "completed");
    assert.equal(done.result.isError, true);
    assert.equal(done.result.content[0].text, "delegate failed [agent-exit]: agent died");
  } finally {
    await raw.close();
  }
});

test("tasks/cancel after the turn has ended leaves the task to complete", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let turnEnded;
  const ended = new Promise((r) => { turnEnded = r; });
  const runDelegate = async ({ onSessionReady, onPromptSent, onTurnEnd, signal }) => {
    onSessionReady("sess-ended", { cancel: async () => {}, stop: () => true });
    onPromptSent("sess-ended");
    onTurnEnd();
    turnEnded();
    await gate;
    return { result: "kept", sessionId: "sess-ended", aborted: signal.aborted };
  };
  const raw = await connectRaw({ runDelegate, tasks: createTaskStore() });
  try {
    const { result } = await raw.call().reply;
    await ended;
    await raw.send("tasks/cancel", { taskId: result.taskId }).reply;
    release();
    const done = await waitForTask(raw, result.taskId);
    assert.equal(done.status, "completed");
    assert.deepEqual(payload(done.result), { result: "kept", sessionId: "sess-ended", aborted: false });
  } finally {
    await raw.close();
  }
});

test("a 2025-era request that lists the tasks extension in _meta still gets a plain result", async () => {
  const runDelegate = async ({ onSessionReady, onPromptSent }) => {
    onSessionReady("sess-2025", { cancel: async () => {}, stop: () => true });
    onPromptSent?.("sess-2025");
    return { result: "plain", sessionId: "sess-2025" };
  };
  const { client, close } = await connectEra(undefined, { runDelegate, tasks: createTaskStore() });
  try {
    const res = await client.callTool({
      name: "delegate",
      arguments: { workspace: process.cwd(), spec: "x" },
      _meta: {
        [CLIENT_CAPABILITIES_META_KEY]: { extensions: { [TASKS_EXTENSION]: {} } },
        [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
      },
    });
    assert.equal(payload(res).result, "plain");
  } finally {
    await close();
  }
});

test("steer and cancel by task id reach only that task's run, and a finished task's id reaches none", async () => {
  const raw = await connectRaw({ runDelegate: realOver("fake-acp.js"), tasks: createTaskStore() });
  const tool = async (name, args) => JSON.parse((await raw.send("tools/call", { name, arguments: args }).reply).result.content[0].text);
  const status = async (taskId) => (await raw.send("tasks/get", { taskId }).reply).result.status;
  try {
    // Two agents, each opening its own sess-1: one session id, two runs.
    const [a, b] = (await Promise.all([raw.call({ spec: "STEERABLE task" }).reply, raw.call({ spec: "STEERABLE task" }).reply])).map((r) => r.result);
    assert.deepEqual(await tool("steer", { sessionId: a.taskId, message: "go left" }), { status: "steered", sessionId: "sess-1" });
    const doneA = await waitForTask(raw, a.taskId);
    assert.equal(JSON.parse(doneA.result.content[0].text).result, "STEERED: go left");
    assert.equal(await status(b.taskId), "working");
    assert.deepEqual(await tool("steer", { sessionId: a.taskId, message: "go right" }), { status: "not-running", sessionId: "sess-1" });
    assert.deepEqual(await tool("cancel", { sessionId: a.taskId, force: true }), { status: "not-running", sessionId: "sess-1" });
    assert.equal(await status(b.taskId), "working");
    assert.deepEqual(await tool("cancel", { sessionId: b.taskId }), { status: "cancelled", sessionId: "sess-1" });
    const doneB = await waitForTask(raw, b.taskId);
    assert.equal(JSON.parse(doneB.result.content[0].text).cancelRequested, true);
  } finally {
    await raw.close();
  }
});

test("tasks/update needs its inputResponses map", async () => {
  let finish;
  const held = new Promise((resolve) => (finish = resolve));
  const runDelegate = async (opts) => {
    opts.onPromptSent?.("sess-update");
    await held;
    return { result: "ok", sessionId: "sess-update" };
  };
  const raw = await connectRaw({ runDelegate, tasks: createTaskStore() });
  try {
    const { result: task } = await raw.call().reply;
    assert.equal(task.resultType, "task", JSON.stringify(task));
    assert.equal((await raw.send("tasks/update", { taskId: task.taskId }).reply).error?.code, -32602);
    assert.equal((await raw.send("tasks/update", { taskId: task.taskId, inputResponses: {} }).reply).error, undefined);
    finish();
  } finally {
    await raw.close();
  }
});

test("a task's id resumes the session its run opened, after tasks/cancel stopped it", async () => {
  const pids = [];
  const stopped = realOver("escalation-stub.js", {}, pids);
  const resumes = [];
  const resumed = async (opts) => { resumes.push(opts.resumeSessionId); return { result: "ok", sessionId: opts.resumeSessionId, resumed: true }; };
  const raw = await connectRaw({ runDelegate: (opts) => (opts.resumeSessionId ? resumed : stopped)(opts), tasks: createTaskStore() });
  try {
    const { result: task } = await raw.call().reply;
    await raw.send("tasks/cancel", { taskId: task.taskId }).reply;
    assert.ok(await waitUntil(() => !isAlive(pids[0])), "the agent must be stopped");
    await raw.call({ resumeSessionId: task.taskId }, { tasks: false }).reply;
    assert.deepEqual(resumes, ["sess-escalate"]);
  } finally {
    await raw.close();
  }
});

test("a task's id still resumes its session once the task itself is dropped", async () => {
  let t = Date.now();
  const pids = [];
  const stopped = realOver("escalation-stub.js", {}, pids);
  const resumes = [];
  const resumed = async (opts) => { resumes.push(opts.resumeSessionId); return { result: "ok", sessionId: opts.resumeSessionId, resumed: true }; };
  const tasks = createTaskStore({ now: () => t });
  const raw = await connectRaw({ runDelegate: (opts) => (opts.resumeSessionId ? resumed : stopped)(opts), tasks });
  try {
    const { result: task } = await raw.call().reply;
    await raw.send("tasks/cancel", { taskId: task.taskId }).reply;
    assert.ok(await waitUntil(() => !isAlive(pids[0])), "the agent must be stopped");
    t += 60 * 60 * 1000 + 1;
    assert.equal(tasks.get(task.taskId), undefined, "the task should have been dropped");
    await raw.call({ resumeSessionId: task.taskId }, { tasks: false }).reply;
    assert.deepEqual(resumes, ["sess-escalate"]);
  } finally {
    await raw.close();
  }
});
