import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { listSessions } from "../src/list-sessions.js";
import { rpcError, stubClient } from "./fixtures/delegate-helpers.js";

const factory = (list, seen = {}) => () => {
  const client = stubClient();
  client.listSessions = async (params) => { seen.params = params; return list(); };
  client.stop = async () => { seen.stopped = true; };
  return client;
};

test("listSessions asks for the workspace and returns its dated sessions, newest first", async () => {
  const seen = {};
  const row = (sessionId, updatedAt, title) => ({ sessionId, cwd: "x", title, updatedAt });
  const out = await listSessions({ workspace: ".", clientFactory: factory(() => ({ sessions: [
    row("old", "2026-12-01T00:00:00Z", "Old"), row("undated", "0001-01-01T00:00:00Z", "Elsewhere"), row("new", "2026-12-31T00:00:00Z", ""),
  ] }), seen) });
  assert.deepEqual(out, { workspace: path.resolve("."), sessions: [
    { sessionId: "new", updatedAt: "2026-12-31T00:00:00Z" }, { sessionId: "old", title: "Old", updatedAt: "2026-12-01T00:00:00Z" },
  ] });
  assert.deepEqual(seen, { params: { cwd: path.resolve(".") }, stopped: true });
});

test("listSessions returns 20 and counts the rest", async () => {
  const sessions = Array.from({ length: 23 }, (_, i) => ({ sessionId: `s${i}`, updatedAt: new Date(Date.UTC(2026, 0, i + 1)).toISOString() }));
  const out = await listSessions({ workspace: ".", clientFactory: factory(() => ({ sessions })) });
  assert.deepEqual([out.sessions.length, out.sessions[0].sessionId, out.omitted], [20, "s22", 3]);
});

test("listSessions stops agy when the listing fails, hangs or is aborted", async () => {
  for (const [list, opts, expected] of [
    [() => { throw rpcError(-32603, "broken"); }, () => ({}), /broken/],
    [() => new Promise(() => {}), () => ({ timeoutMs: 30 }), /timeout after 30ms/],
    [() => new Promise(() => {}), () => ({ signal: AbortSignal.timeout(30) }), /aborted/],
  ]) {
    const seen = {};
    await assert.rejects(listSessions({ workspace: ".", clientFactory: factory(list, seen), ...opts() }), expected);
    assert.equal(seen.stopped, true);
  }
});
