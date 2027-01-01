import process from "node:process";
import { InMemoryTransport, CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { runDelegate as realRunDelegate } from "../../src/delegate.js";
import { buildServer } from "../../src/server.js";
import { TASKS_EXTENSION } from "../../src/tasks.js";
import { stubClientFactory } from "./server-helpers.js";

// Agents started through realOver. Closing a raw connection kills any still running, so a failed
// assertion cannot leave a hung agent holding the test process open. Handles, not pids: Windows gives
// a dead process's pid to a new one within seconds.
const agents = [];

// A 2026-07-28 host in raw JSON-RPC: the SDK client fails a call answered with a task.
export async function connectRaw(serverOpts) {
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

export async function waitForTask(raw, taskId, done = (t) => t.status !== "working", timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { result, error } = await raw.send("tasks/get", { taskId }).reply;
    if (error) throw new Error(`tasks/get ${taskId}: ${JSON.stringify(error)}`);
    if (done(result)) return result;
    if (Date.now() > deadline) throw new Error(`task ${taskId} still ${result.status}: ${result.statusMessage}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

export const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; } };
export async function waitUntil(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  return check();
}

// The real runDelegate over a fixture process, recording each agent's pid.
export function realOver(stubFile, extra = {}, pids = [], registry = undefined) {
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
