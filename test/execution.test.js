import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { tmpdir } from "node:os";
import { executionSummary, RECENT_COMMANDS, OLDER_FAILED_COMMANDS } from "../src/execution.js";
import { msgChunk, replayResult, runCommand } from "./fixtures/delegate-helpers.js";

const readFileCall = (id, status) => ({
  sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update", toolCallId: id, name: "read_file",
  kind: "read", status, title: "File a.js", rawInput: { Path: "a.js" },
});

test("execution counts a tool kind that names an Object property like any other", () => {
  const summary = executionSummary(new Map([["t1", { kind: "constructor" }], ["t2", { kind: "__proto__" }], ["t3", { kind: "constructor" }]]));
  assert.equal(JSON.stringify(summary.toolCalls), '{"constructor":2,"__proto__":1}');
});

test("execution keeps a finished command apart from a new one agy runs under the same id", async () => {
  const out = await replayResult([
    runCommand("t1", "npm test"), runCommand("t1", "npm test", "completed", 1),
    runCommand("t1", "npm run lint"),
    msgChunk("Done."),
  ]);
  assert.equal(out.execution.toolCalls.execute, 2);
  assert.deepEqual(out.execution.commands, [{ command: "npm test", exitCode: 1 }, { command: "npm run lint", status: "in_progress" }]);
});

test("execution counts each tool call once by kind and lists a repeated command once, at its last run", async () => {
  const plan = { ArtifactMetadata: { Summary: "plan" }, Content: "# plan", Path: path.join(tmpdir(), "brain", "plan.md") };
  const out = await replayResult([
    readFileCall("r1", "in_progress"),
    readFileCall("r1", "completed"),
    runCommand("c1", "npm test", "in_progress"),
    runCommand("c1", "npm test", "completed", 1),
    runCommand("c2", "npm test", "in_progress"),
    runCommand("c2", "npm test", "completed", 0),
    { sessionUpdate: "tool_call", toolCallId: "w1", name: "write_file", kind: "edit", status: "completed", rawInput: plan },
    { sessionUpdate: "tool_call", toolCallId: "q1", name: "ask_question", kind: "other", status: "completed", rawInput: { questions: [] } },
    // agy re-sends finished calls at the end of a turn; a stale in_progress does not reopen one.
    readFileCall("r1", "completed"),
    { ...runCommand("c1", "npm test", "completed", 1), sessionUpdate: "tool_call" },
    { ...runCommand("c2", "npm test", "in_progress"), sessionUpdate: "tool_call_update" },
    msgChunk("Tests pass."),
  ]);
  assert.deepEqual(out.execution, {
    toolCalls: { read: 1, execute: 2, other: 1 },
    commands: [{ command: "npm test", exitCode: 0, runs: 2 }],
  });
});

test("execution marks a command still running when the turn ended", async () => {
  const out = await replayResult([
    runCommand("bg", "npm run dev", "in_progress"),
    msgChunk("Started the dev server."),
  ]);
  assert.deepEqual(out.execution.commands, [{ command: "npm run dev", status: "in_progress" }]);
});

// Commands run once each, in order: i fails with exit 2 when failing(i), else passes.
const commandRun = (count, failing = () => false) => {
  const updates = [];
  for (let i = 0; i < count; i++) {
    updates.push(runCommand(`c${i}`, `step ${i}`, "in_progress"), runCommand(`c${i}`, `step ${i}`, "completed", failing(i) ? 2 : 0));
  }
  return updates;
};

test("execution lists the newest commands, passing ones included, and keeps older failures", async () => {
  const updates = commandRun(15, (i) => i === 1);
  // Started early and never finished: a failure for this purpose, kept though older.
  updates.splice(4, 0, runCommand("bg", "npm run dev", "in_progress"));
  updates.push(runCommand("long", "x".repeat(400), "in_progress"), runCommand("long", "x".repeat(400), "completed", 0));
  const out = await replayResult([...updates, msgChunk("done")]);
  assert.equal(out.execution.toolCalls.execute, 17);
  assert.deepEqual(out.execution.commands.slice(0, 2), [
    { command: "step 1", exitCode: 2 },
    { command: "npm run dev", status: "in_progress" },
  ]);
  const recent = out.execution.commands.slice(2);
  assert.equal(recent.length, RECENT_COMMANDS);
  assert.deepEqual(recent.slice(0, -1).map((c) => c.command), ["step 8", "step 9", "step 10", "step 11", "step 12", "step 13", "step 14"]);
  assert.deepEqual(recent.at(-1), { command: "x".repeat(150) + "…", exitCode: 0 });
  assert.equal(out.execution.commandsOmitted, 17 - 2 - RECENT_COMMANDS);
});

test("execution keeps at most a few older failures, the newest of them", async () => {
  const out = await replayResult([...commandRun(12 + RECENT_COMMANDS, (i) => i < 12), msgChunk("done")]);
  const older = out.execution.commands.slice(0, -RECENT_COMMANDS);
  assert.deepEqual(older.map((c) => c.command), ["step 7", "step 8", "step 9", "step 10", "step 11"]);
  assert.equal(older.length, OLDER_FAILED_COMMANDS);
  assert.equal(out.execution.commandsOmitted, 12 - OLDER_FAILED_COMMANDS);
});

test("execution is absent when the agent called no tools", async () => {
  const out = await replayResult([msgChunk("Nothing to do.")]);
  assert.equal("execution" in out, false);
});
