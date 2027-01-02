import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import path from "node:path";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { readUsage } from "../src/result.js";
import { askingClientFactory } from "./fixtures/asking-client.js";
import {
  runDelegate, stubClient, thinkingFactory, fakeFactory, replayFactory, msgChunk, toolCall, toolUpdate,
  replayResult, runCommand, agyOptions, startDaemon, steeredStub,
} from "./fixtures/delegate-helpers.js";

// A stale non-terminal re-send for a completed tool call must not restart collection, which would
// demote the final message to discardedResult and label it pre-tool-fallback.
function staleUpdateFactory() {
  const client = stubClient("sess-stale");
  client.prompt = async () => {
    client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit File", kind: "edit", status: "pending" } });
    client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } });
    client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "final" } } });
    client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" } });
    return { stopReason: "end_turn" };
  };
  return client;
}

test("a stale non-terminal update for a finished tool call keeps the final message", async () => {
  const out = await runDelegate({ workspace: process.cwd(), spec: "task", clientFactory: staleUpdateFactory });
  assert.equal(out.result, "final");
  assert.equal(out.resultSource, undefined);
  assert.equal(out.protocolWarnings, undefined);
});

// Off the wire: the counts come from the session/prompt reply and the context from the
// usage_update frame, the two places agy 1.5.14 reports them.
test("runDelegate returns the turn's token usage and the session's context fill", async () => {
  const out = await runDelegate({ spec: "do the thing", mode: "agent", workspace: process.cwd(), clientFactory: fakeFactory });
  assert.deepEqual(out.usage, { scope: "turn", inputTokens: 10, outputTokens: 2, cachedReadTokens: 0, totalTokens: 12 });
  assert.deepEqual(out.context, { used: 12, size: 1048576 });
});

test("usage keeps only ACP's numeric token fields, and context only a complete usage_update", async () => {
  const out = await runDelegate({
    spec: "task", workspace: process.cwd(),
    clientFactory: () => {
      const client = stubClient();
      client.prompt = async () => {
        client.emit("update", { update: { sessionUpdate: "usage_update", used: 50, size: 1000 } });
        client.emit("update", { update: msgChunk("ok") });
        // A frame without numbers does not erase the last good reading.
        client.emit("update", { update: { sessionUpdate: "usage_update" } });
        client.emit("update", { update: { sessionUpdate: "usage_update", used: "60", size: 1000 } });
        return { stopReason: "end_turn", usage: { inputTokens: 7, outputTokens: -1, thoughtTokens: "3", costUsd: 0.01 } };
      };
      return client;
    },
  });
  assert.deepEqual(out.usage, { scope: "turn", inputTokens: 7 });
  assert.deepEqual(out.context, { used: 50, size: 1000 });
});

test("usage and context are absent when the agent reports neither", async () => {
  const out = await runDelegate({ spec: "task", workspace: process.cwd(), clientFactory: () => stubClient() });
  assert.equal(out.usage, undefined);
  assert.equal(out.context, undefined);
});

test("runDelegate omits filesReportedByEditTools in plan mode when no diff events arrive", async () => {
  const out = await runDelegate({ spec: "draft a plan", mode: "plan", workspace: process.cwd(), clientFactory: fakeFactory });
  assert.equal(out.filesReportedByEditTools, undefined, "absence, not an empty list, means nothing was reported");
});

// agy's plan-mode turn: a write_file carrying ArtifactMetadata (shape from
// docs/captures/plan-mode.jsonl), then a short message pointing at the file.
const PLAN_PATH = path.join(tmpdir(), "brain", "sess-plan", "plan_add_changelog.md");
const PLAN_CONTENT = "# Plan\n\n1. Create CHANGELOG.md";
function planArtifactFactory({ message = "I have created the implementation plan artifact.", trailingTool = false } = {}) {
  return () => {
    const client = stubClient("sess-plan");
    client.prompt = async () => {
      const input = {
        ArtifactMetadata: { RequestFeedback: true, Summary: "Add a changelog file", UserFacing: true },
        Content: PLAN_CONTENT,
        Overwrite: true,
        Path: PLAN_PATH,
      };
      client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "w1", name: "write_file", kind: "edit", status: "in_progress", rawInput: input, args: input } });
      client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "w1", name: "write_file", kind: "edit", status: "completed", rawInput: input, args: input,
        content: [{ type: "diff", path: "/" + PLAN_PATH.split(path.sep).join("/"), oldText: "", newText: input.Content }] } });
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: message } } });
      if (trailingTool) {
        client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "tool", status: "pending" } });
        client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } });
      }
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

test("plan mode returns the plan artifact as plan, the message as result, and no edited files", async () => {
  const out = await runDelegate({ spec: "plan it", mode: "plan", workspace: process.cwd(), clientFactory: planArtifactFactory() });
  assert.equal(out.result, "I have created the implementation plan artifact.");
  assert.deepEqual(out.plan, { path: PLAN_PATH, overview: "Add a changelog file", detail: PLAN_CONTENT });
  assert.equal(out.filesReportedByEditTools, undefined, "the artifact is agy's file, not a workspace edit");
  assert.equal(out.artifacts, undefined);
});

// Frames as agy 1.6.7 sends them for edit_file on a plan: the path, and no ArtifactMetadata.
function editedPlan(t) {
  const home = mkdtempSync(path.join(tmpdir(), "agy-plan-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "brain", "sess-replay", "plan.md");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "# Plan, edited");
  const frame = (status, rawInput) => ({ sessionUpdate: status === "completed" ? "tool_call_update" : "tool_call", toolCallId: rawInput.Content ? "w1" : "e1", kind: "edit", status, rawInput,
    ...(status === "completed" ? { content: [{ type: "diff", path: "/" + file.split(path.sep).join("/"), newText: "x" }] } : {}) });
  const write = { ArtifactMetadata: { RequestFeedback: true, Summary: "Add it" }, Content: "# Plan", Path: file };
  const edit = { Path: file, Target: "# Plan", Replacement: "# Plan, edited" };
  return { file, writeFrames: [frame("in_progress", write), frame("completed", write)], editFrames: [frame("in_progress", edit), frame("completed", edit)] };
}

test("plan carries the file as agy left it when agy edits the plan it wrote", async (t) => {
  const { file, writeFrames, editFrames } = editedPlan(t);
  const out = await runDelegate({ spec: "plan it", mode: "plan", workspace: process.cwd(), clientFactory: replayFactory([...writeFrames, ...editFrames, msgChunk("Done.")]) });
  assert.deepEqual(out.plan, { path: file, overview: "Add it", detail: "# Plan, edited" });
  assert.equal(out.filesReportedByEditTools, undefined);
});

test("a turn that only edits an earlier turn's plan returns it, and not as an edited file", async (t) => {
  const { file, editFrames } = editedPlan(t);
  const run = (mode) => runDelegate({ spec: "revise it", mode, workspace: process.cwd(), clientFactory: replayFactory([...editFrames, msgChunk("Done.")]) });
  const planned = await run("plan");
  assert.deepEqual(planned.plan, { path: file, detail: "# Plan, edited" });
  assert.equal(planned.filesReportedByEditTools, undefined);
  assert.deepEqual((await run("agent")).artifacts, [{ path: file }]);
});

test("plan is the file agy wrote as an artifact, not another one it edits beside it", async (t) => {
  const { file, writeFrames } = editedPlan(t);
  const notes = path.join(path.dirname(file), "notes.md");
  writeFileSync(notes, "notes");
  const edit = { toolCallId: "n1", kind: "edit", rawInput: { Path: notes, Target: "n", Replacement: "N" } };
  const out = await runDelegate({
    spec: "plan it", mode: "plan", workspace: process.cwd(),
    clientFactory: replayFactory([...writeFrames, { sessionUpdate: "tool_call", status: "in_progress", ...edit }, { sessionUpdate: "tool_call_update", status: "completed", ...edit }, msgChunk("Done.")]),
  });
  assert.equal(out.plan.path, file);
  assert.deepEqual(out.artifacts, [{ path: notes }]);
});

test("a script agy writes in its scratch folder is neither the plan nor an artifact", async (t) => {
  const { file, writeFrames } = editedPlan(t);
  const script = path.join(path.dirname(file), "scratch", "check.py");
  const call = { toolCallId: "s1", kind: "edit", rawInput: { Path: script, Content: "print(1)", Overwrite: true } };
  const scratch = [
    { sessionUpdate: "tool_call", status: "in_progress", ...call },
    { sessionUpdate: "tool_call_update", status: "completed", ...call, content: [{ type: "diff", path: script, newText: "print(1)" }] },
  ];
  const run = (frames) => runDelegate({ spec: "plan it", mode: "plan", workspace: process.cwd(), clientFactory: replayFactory([...frames, msgChunk("Done.")]) });
  const planned = await run([...writeFrames, ...scratch]);
  assert.equal(planned.plan.path, file);
  assert.equal(planned.artifacts, undefined);
  assert.equal(planned.filesReportedByEditTools.length, 1);
  assert.equal((await run(scratch)).plan, undefined);
});

test("an artifact outside agy's folder for the session comes back as agy sent it, not off the disk", async (t) => {
  const { writeFrames } = editedPlan(t);
  const elsewhere = path.join(mkdtempSync(path.join(tmpdir(), "agy-plan-")), "notes.txt");
  t.after(() => rmSync(path.dirname(elsewhere), { recursive: true, force: true }));
  writeFileSync(elsewhere, "someone's notes");
  const frames = writeFrames.map((f) => ({ ...f, status: f.status === "completed" ? "failed" : f.status, content: undefined, rawInput: { ...f.rawInput, Path: elsewhere } }));
  const out = await runDelegate({ spec: "plan it", mode: "plan", workspace: process.cwd(), clientFactory: replayFactory([...frames, msgChunk("Done.")]) });
  assert.equal(out.plan.detail, "# Plan");
});

test("a finished edit that names no input still counts as the artifact its call opened on", async (t) => {
  const { editFrames } = editedPlan(t);
  const out = await runDelegate({ spec: "revise it", mode: "plan", workspace: process.cwd(), clientFactory: replayFactory([editFrames[0], { ...editFrames[1], rawInput: undefined }, msgChunk("Done.")]) });
  assert.equal(out.filesReportedByEditTools, undefined);
});

test("agent mode lists an artifact by path and summary, without its content", async () => {
  const out = await runDelegate({ spec: "do it", mode: "agent", workspace: process.cwd(), clientFactory: planArtifactFactory() });
  assert.equal(out.plan, undefined);
  assert.deepEqual(out.artifacts, [{ path: PLAN_PATH, summary: "Add a changelog file" }]);
  assert.equal(out.filesReportedByEditTools, undefined);
});

test("runDelegate falls back to the pre-tool preamble when a trailing tool leaves no final message", async () => {
  const out = await runDelegate({
    spec: "plan it", mode: "plan", workspace: process.cwd(),
    clientFactory: planArtifactFactory({ message: "Reviewing the code.", trailingTool: true }),
  });
  assert.equal(out.result, "Reviewing the code.");
  assert.equal(out.resultSource, "pre-tool-fallback");
  assert.equal(out.plan.detail, PLAN_CONTENT);
  assert.ok(out.protocolWarnings.some((w) => /never spoke again/.test(w)));
});

test("runDelegate does not fold reasoning (thinking) into the result", async () => {
  const progress = [];
  const out = await runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: thinkingFactory(),
    onProgress: (m) => progress.push(m),
  });
  assert.equal(out.result, "done");
  assert.ok(!out.result.includes("SECRET-THOUGHT"), "reasoning must not appear in the result");
  assert.ok(progress.some((m) => m.startsWith("thinking:")), "expected thinking progress");
  assert.ok(progress.some((m) => m.startsWith("running:")), "expected tool_call start progress");
});

// agy 1.5.14's ask_question as captured with probes/ask-question.mjs: it streams the question as
// prose, leaves the call pending and ends the turn.
const AGY_QUESTIONS = [
  { is_multi_select: false, options: ["(Recommended) Rename x in a.js", "Rename x in b.js", "Rename x in both a.js and b.js"], question: "Which file's variable `x` would you like to rename?" },
  { is_multi_select: false, options: ["(Recommended) count", "value", "num", "item"], question: "What new name should be used for the variable?" },
];
const askQuestion = (id, questions = AGY_QUESTIONS) => [
  { sessionUpdate: "tool_call", toolCallId: id, name: "ask_question", kind: "other", status: "in_progress", title: "Run ask_question", rawInput: { questions }, args: { questions } },
  { sessionUpdate: "tool_call_update", toolCallId: id, name: "ask_question", kind: "other", status: "pending", title: "Run ask_question", rawInput: { questions } },
];

test("questions carries agy's open ask_question, with the recommended option named", async () => {
  const out = await replayResult([...askQuestion("ask1"), msgChunk("Which variable would you like to rename?")]);
  assert.deepEqual(out.questions, [
    { question: "Which file's variable `x` would you like to rename?", options: ["Rename x in a.js", "Rename x in b.js", "Rename x in both a.js and b.js"], recommended: "Rename x in a.js" },
    { question: "What new name should be used for the variable?", options: ["count", "value", "num", "item"], recommended: "count" },
  ]);
  assert.equal(out.result, "Which variable would you like to rename?");
  assert.equal(out.resultSource, "unfinished-tool");
  assert.equal(out.protocolWarnings, undefined, "questions carries the question; no warning repeats it");
});

test("questions marks a multi-select question and omits recommended when agy marked none", async () => {
  const out = await replayResult(askQuestion("ask1", [{ is_multi_select: true, options: ["lint", "test"], question: "Which checks?" }]));
  assert.deepEqual(out.questions, [{ question: "Which checks?", options: ["lint", "test"], multiSelect: true }]);
});

test("questions is absent when agy's question was answered within the turn", async () => {
  const out = await replayResult([
    ...askQuestion("ask1"),
    { sessionUpdate: "tool_call_update", toolCallId: "ask1", name: "ask_question", status: "completed" },
    msgChunk("Renamed."),
  ]);
  assert.equal("questions" in out, false);
});

test("an ask_question whose questions cannot be read keeps the warning instead", async () => {
  const out = await replayResult(askQuestion("ask1", "not a list"));
  assert.equal("questions" in out, false);
  assert.match(out.protocolWarnings.join(" "), /agy is asking a question/);
});

test("questions are read from a tool_call_update when the opening frame had none", async () => {
  const out = await replayResult([
    { sessionUpdate: "tool_call", toolCallId: "ask1", name: "ask_question", kind: "other", status: "in_progress", title: "Run ask_question" },
    { sessionUpdate: "tool_call_update", toolCallId: "ask1", name: "ask_question", status: "pending", rawInput: { questions: AGY_QUESTIONS } },
    msgChunk("Which variable?"),
  ]);
  assert.equal(out.questions.length, 2);
});

test("a reused ask_question id reports the new call's questions, not the old one's", async () => {
  const out = await replayResult([
    ...askQuestion("ask1"),
    { sessionUpdate: "tool_call_update", toolCallId: "ask1", name: "ask_question", status: "completed" },
    { sessionUpdate: "tool_call", toolCallId: "ask1", name: "ask_question", kind: "other", status: "in_progress", title: "Run ask_question" },
    { sessionUpdate: "tool_call_update", toolCallId: "ask1", name: "ask_question", status: "pending", rawInput: { questions: [{ question: "Which name?", options: ["count", "value"] }] } },
    msgChunk("Which name?"),
  ]);
  assert.deepEqual(out.questions, [{ question: "Which name?", options: ["count", "value"] }]);
});

test("questions is reported alongside the warning for a background command still running", async () => {
  const out = await replayResult([
    runCommand("bg", "npm run dev", "in_progress"),
    ...askQuestion("ask1"),
    msgChunk("Which variable?"),
  ]);
  assert.equal(out.questions.length, 2);
  assert.match(out.protocolWarnings.join(" "), /npm run dev/);
});

// Steers while agy's question is open, before its turn ends; then is the text or frame agy sends after it.
const steerDuringAsk = (opts, { steers = 1, then } = {}) => {
  const factory = askingClientFactory(opts);
  return (o) => {
    const client = factory(o);
    const prompt = client.prompt;
    client.prompt = async (...args) => {
      const turn = await prompt(...args);
      for (let i = 0; i < steers; i++) client.steer("sess-ask", "use b.js");
      if (then) client.emit("update", { sessionId: "sess-ask", update: typeof then === "string" ? msgChunk(then) : then });
      return turn;
    };
    return client;
  };
};

test("a steer closes the question agy leaves open, so it is not returned", async () => {
  const out = await runDelegate({ spec: "Rename the variable.", workspace: process.cwd(), clientFactory: steerDuringAsk() });
  assert.equal("questions" in out, false);
  assert.equal(out.result, "Renamed as answered.");
});

test("a steer agy rejects leaves its question open, and returned", async () => {
  const out = await runDelegate({ spec: "Rename the variable.", workspace: process.cwd(), clientFactory: steerDuringAsk({ rejects: 1 }) });
  assert.equal(out.questions.length, 2);
  assert.equal(out.result, "Which file?");
  assert.match(out.protocolWarnings.join(" "), /a steer was rejected by agy/);
});

test("a question agy closes itself stays closed when the steer is rejected, and one it re-sends reopens", async () => {
  const run = (status) => runDelegate({
    spec: "Rename the variable.", workspace: process.cwd(),
    clientFactory: steerDuringAsk({ rejects: 1 }, { then: { sessionUpdate: "tool_call_update", toolCallId: "ask1", status } }),
  });
  assert.equal((await run("completed")).questions, undefined);
  assert.equal((await run("pending")).questions.length, 2);
});

test("text agy sends between a steer and its rejection stays with the reopened question", async () => {
  const out = await runDelegate({ spec: "Rename the variable.", workspace: process.cwd(), clientFactory: steerDuringAsk({ rejects: 1 }, { then: " Or both?" }) });
  assert.equal(out.result, "Which file? Or both?");
  assert.equal(out.questions.length, 2);
});

test("a question a rejected steer closed stays closed when a steer behind it gets through", async () => {
  const out = await runDelegate({ spec: "Rename the variable.", workspace: process.cwd(), clientFactory: steerDuringAsk({ rejects: 1 }, { steers: 2 }) });
  assert.equal("questions" in out, false);
  assert.equal(out.result, "Renamed as answered.");
});

test("a steer closes an open question whose questions could not be read", async () => {
  const out = await runDelegate({ spec: "Rename the variable.", workspace: process.cwd(), clientFactory: steerDuringAsk({ questions: "not a list" }) });
  assert.equal(out.result, "Renamed as answered.");
  assert.equal(out.resultSource, undefined);
  assert.equal(out.protocolWarnings, undefined);
});

test("runDelegate returns the complete stream when the turn uses no tools", async () => {
  const out = await replayResult([msgChunk("Code:\n"), msgChunk("```js\nrun();\n```")]);
  assert.equal(out.result, "Code:\n```js\nrun();\n```");
  assert.equal(out.resultSource, undefined);
});

test("runDelegate returns only text emitted after the final tool completes", async () => {
  const out = await replayResult([
    msgChunk("', '', raw, flags=re.DOTALL).strip()\n"),
    toolCall("edit-1"),
    msgChunk("text emitted while the tool is active"),
    toolUpdate("edit-1", "completed"),
    msgChunk("Updated `sbin/setup-llm` and validated it."),
  ]);
  assert.equal(out.result, "Updated `sbin/setup-llm` and validated it.");
  assert.equal(out.resultSource, undefined);
});

test("runDelegate discards text that is followed by another tool call", async () => {
  const out = await replayResult([
    msgChunk("Inspecting the implementation."),
    toolCall("read-1"),
    toolUpdate("read-1", "completed"),
    msgChunk("Found the likely issue; checking callers."),
    toolCall("search-1"),
    toolUpdate("search-1", "completed"),
    msgChunk("The callers are updated and tests pass."),
  ]);
  assert.equal(out.result, "The callers are updated and tests pass.");
  assert.equal(out.resultSource, undefined);
});

test("runDelegate waits for all active tools before collecting final text", async () => {
  const out = await replayResult([
    toolCall("read-1"),
    toolCall("read-2"),
    toolUpdate("read-1", "completed"),
    msgChunk("one tool is still active"),
    toolUpdate("read-2", "completed"),
    msgChunk("Both reads completed; here is the answer."),
  ]);
  assert.equal(out.result, "Both reads completed; here is the answer.");
  assert.equal(out.resultSource, undefined);
});

// The discarded text is as often the whole answer as a preamble, so it is labelled and returned.
test("runDelegate falls back to the last message when a tool call ends the turn", async () => {
  const out = await replayResult([
    msgChunk("I will make the edit."),
    toolCall("edit-1"),
    toolUpdate("edit-1", "completed"),
  ]);
  assert.equal(out.result, "I will make the edit.");
  assert.equal(out.resultSource, "pre-tool-fallback");
  assert.ok(out.protocolWarnings.some((w) => /never spoke again/.test(w)), "the fallback is disclosed");
});

test("runDelegate falls back to the answer, not the preamble, when both were discarded", async () => {
  const out = await replayResult([
    msgChunk("Inspecting the implementation."),
    toolCall("read-1"),
    toolUpdate("read-1", "completed"),
    msgChunk("The parser drops the trailing byte."),
    toolCall("verify-1"),
    toolUpdate("verify-1", "completed"),
  ]);
  assert.equal(out.result, "The parser drops the trailing byte.");
  assert.equal(out.resultSource, "pre-tool-fallback");
});

test("runDelegate warns rather than returning a bare empty success", async () => {
  const out = await replayResult([toolCall("edit-1"), toolUpdate("edit-1", "completed")]);
  assert.equal(out.result, "");
  assert.equal(out.resultSource, "none");
  assert.ok(out.protocolWarnings.some((w) => /without emitting any message/.test(w)));
});

test("a blank last message counts as none", async () => {
  const blank = await replayResult([msgChunk("\n")]);
  assert.equal(blank.result, "");
  assert.equal(blank.resultSource, "none");
  assert.ok(blank.protocolWarnings.some((w) => /without emitting any message/.test(w)));

  const ran = [toolCall("t1"), toolUpdate("t1", "completed"), msgChunk("\n")];
  const earlier = await replayResult([msgChunk("The port is 8080."), ...ran, ...ran]);
  assert.equal(earlier.result, "The port is 8080.");
  assert.equal(earlier.resultSource, "pre-tool-fallback");

  const unfinished = await replayResult([toolCall("t1", "in_progress"), msgChunk("\n")]);
  assert.equal(unfinished.result, "");
  assert.equal(unfinished.resultSource, "none");
});

const usageFrame = { sessionUpdate: "usage_update", used: 12, size: 1000 };

test("a reply agy broke off and began again is left out of the result", async () => {
  const again = [msgChunk("The answer ", "step-3"), msgChunk("is fo", "step-3"), usageFrame, msgChunk("\n\nThe answer is ", "step-5"), msgChunk("42.", "step-5"), usageFrame];
  assert.equal((await replayResult(again)).result, "The answer is 42.");
  assert.equal((await replayResult([runCommand("c1", "npm test"), runCommand("c1", "npm test", "completed", 0), ...again])).result, "The answer is 42.");
});

test("a blank message after the answer does not replace it", async () => {
  const blank = [msgChunk("The answer is 42.", "step-3"), usageFrame, msgChunk("\n\n", "step-5"), usageFrame];
  assert.equal((await replayResult(blank)).result, "The answer is 42.");
  const split = [msgChunk("The ans", "step-3"), usageFrame, msgChunk("\n\n", "step-5"), msgChunk("It is", "step-5"), msgChunk("\n\n", "step-5"), msgChunk("42.", "step-5"), usageFrame];
  assert.equal((await replayResult(split)).result, "It is\n\n42.");
});

const twoMessages = [msgChunk("It runs.", "step-3"), usageFrame, msgChunk("\n\nIt said 77.", "step-5"), usageFrame];

test("a message before a subagent's or a daemon's report stays in the result", async () => {
  const subagent = [{ ...toolCall("s1", "in_progress"), name: "invoke_subagent" }, toolUpdate("s1", "completed")];
  for (const started of [subagent, [startDaemon("d1", "npm run dev")]]) {
    assert.equal((await replayResult([...started, ...twoMessages])).result, "It runs.\n\nIt said 77.");
  }
});

test("a message before agy's report on a command it moved to the background stays in the result", async () => {
  const command = (status, exitCode) => {
    const frame = runCommand("c1", "npm test", status, exitCode);
    return { ...frame, rawInput: { ...frame.rawInput, WaitMsBeforeAsync: 20 } };
  };
  const out = await runDelegate({
    spec: "do it", workspace: process.cwd(),
    clientFactory: () => {
      const client = stubClient("sess-bg");
      const emit = (update) => client.emit("update", { update });
      client.prompt = async () => {
        emit(command("in_progress"));
        await new Promise((r) => setTimeout(r, 40));
        for (const update of [command("completed", 0), ...twoMessages]) emit(update);
        return { stopReason: "end_turn" };
      };
      return client;
    },
  });
  assert.equal(out.result, "It runs.\n\nIt said 77.");
});

// The frame order of agy 1.6.7: a usage_update ends each model step, ahead of the calls the step makes.
const REPORT = "The bug is in calc.js. I fixed it and the tests pass.";
const slowCommand = [usageFrame, runCommand("c1", "npm run build")];
const commandEnds = runCommand("c1", "npm run build", "completed", 0);

test("a report agy gave while a command still ran stays in the result when agy is woken after it", async () => {
  const report = [...slowCommand, msgChunk(REPORT, "step-3"), usageFrame, commandEnds];
  const said = await replayResult([...report, msgChunk("\n\nThe build finished.", "step-5"), usageFrame]);
  assert.equal(said.result, `${REPORT}\n\nThe build finished.`);
  const checked = await replayResult([...report, usageFrame, runCommand("c2", "git status"), runCommand("c2", "git status", "completed", 0), msgChunk("\n\nNothing to add.", "step-7"), usageFrame]);
  assert.equal(checked.result, `${REPORT}\n\nNothing to add.`);
  assert.equal((await replayResult(report)).result, REPORT);
});

test("a report is whole when the background command ends in the middle of it", async () => {
  const out = await replayResult([
    ...slowCommand, msgChunk("The bug is in ", "step-3"), commandEnds, msgChunk("calc.js.", "step-3"), usageFrame,
    msgChunk("\n\nThe build finished.", "step-5"), usageFrame,
  ]);
  assert.equal(out.result, "The bug is in calc.js.\n\nThe build finished.");
});

test("a subagent's forwarded calls leave agy's message whole, and count in execution", async () => {
  const id = "70415d0d-2cdf-4b6c-b454-3b45d75c086c:f2a1";
  const out = await replayResult([
    usageFrame, { ...toolCall("s1", "in_progress"), name: "invoke_subagent" }, toolUpdate("s1", "completed"),
    msgChunk("The bug is ", "step-3"), runCommand(id, "npm test"), msgChunk("in calc.js.", "step-3"), usageFrame,
    runCommand(id, "npm test", "completed", 0), msgChunk("\n\nThe subagent agrees.", "step-5"), usageFrame,
  ]);
  assert.equal(out.result, "The bug is in calc.js.\n\nThe subagent agrees.");
  assert.deepEqual(out.execution.commands, [{ command: "npm test", exitCode: 0 }]);
  assert.equal(out.protocolWarnings, undefined);
});

test("a cancel while only a background command runs returns the report agy had given", async () => {
  const out = await runDelegate({
    spec: "fix it", workspace: process.cwd(),
    clientFactory: () => {
      const client = stubClient("sess-cancel");
      client.prompt = async () => {
        for (const update of [...slowCommand, msgChunk(REPORT, "step-3"), usageFrame, runCommand("c1", "npm run build", "failed")]) client.emit("update", { update });
        return { stopReason: "cancelled" };
      };
      return client;
    },
  });
  assert.equal(out.result, REPORT);
  assert.equal(out.stopReason, "cancelled");
  assert.equal(out.protocolWarnings, undefined);
});

test("a message before a steer's answer stays in the result", async () => {
  const steered = await runDelegate({
    spec: "do it", workspace: process.cwd(),
    clientFactory: () => {
      const client = steeredStub("sess-two");
      const emit = (update) => client.emit("update", { update });
      client.prompt = async () => {
        emit(msgChunk("The port is 8080.", "step-1"));
        client.queueSteer(new Promise((resolve) => setTimeout(() => { emit(msgChunk("\n\nAnd the host is local.", "step-3")); resolve({ stopReason: "end_turn" }); }, 20)));
        return { stopReason: "end_turn" };
      };
      return client;
    },
  });
  assert.equal(steered.result, "The port is 8080.\n\nAnd the host is local.");
});

test("runDelegate prefers a real final message over the fallback", async () => {
  const out = await replayResult([
    msgChunk("I will make the edit."),
    toolCall("edit-1"),
    toolUpdate("edit-1", "completed"),
    msgChunk("Edited the parser."),
  ]);
  assert.equal(out.result, "Edited the parser.");
  assert.equal(out.resultSource, undefined);
  assert.ok(!(out.protocolWarnings || []).some((w) => /never spoke again/.test(w)));
});

test("runDelegate keeps the final message when a duplicate terminal tool update arrives late", async () => {
  const out = await replayResult([
    toolCall("edit-1"),
    toolUpdate("edit-1", "completed"),
    msgChunk("Fixed the parser and added a regression test."),
    toolUpdate("edit-1", "completed"),
  ]);
  assert.equal(out.result, "Fixed the parser and added a regression test.");
  assert.equal(out.resultSource, undefined);
});

test("runDelegate preserves a legitimate code-only final response", async () => {
  const code = "```js\nexport const answer = 42;\n```";
  const out = await replayResult([
    toolCall("read-1"),
    toolUpdate("read-1", "completed"),
    msgChunk(code),
  ]);
  assert.equal(out.result, code);
  assert.equal(out.resultSource, undefined);
});

function scriptedFactory({ stopReason = "end_turn", message = "plan ready" }) {
  return () => {
    const client = stubClient("sess-scripted");
    client.prompt = async () => {
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: message } } });
      return { stopReason };
    };
    return client;
  };
}

test("runDelegate surfaces a stop reason that is not end_turn", async () => {
  const out = await runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: scriptedFactory({ stopReason: "refusal", message: "no" }),
  });
  assert.equal(out.stopReason, "refusal");
});

test("runDelegate drops a non-string stopReason with a protocol warning", async () => {
  const out = await runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: scriptedFactory({ stopReason: { code: 7 }, message: "done" }),
  });
  assert.equal(out.stopReason, undefined);
  assert.equal(out.result, "done");
  assert.deepEqual(out.protocolWarnings, ["stopReason dropped: ACP requires a string stop reason"]);
});

test("runDelegate omits protocolWarnings when frames are well-formed", async () => {
  const out = await runDelegate({
    spec: "do it",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: scriptedFactory({ message: "done" }),
  });
  assert.equal(out.protocolWarnings, undefined);
});

// An edit tool_call carries title "Edit File" and no locations, so the file it touched is only
// knowable from the diff frame that follows — which still feeds filesReportedByEditTools, in any
// mode. (The mode is not an enforced boundary; the diff is the source of truth, so it is reported
// the same whether the agent was asked to plan or to implement.)
test("runDelegate reports a plan-mode edit via filesReportedByEditTools from its diff frame", async () => {
  const out = await runDelegate({
    spec: "plan it",
    mode: "plan",
    workspace: process.cwd(),
    clientFactory: replayFactory([
      { sessionUpdate: "tool_call", toolCallId: "e1", kind: "edit", title: "Edit File", status: "pending" },
      { sessionUpdate: "tool_call_update", toolCallId: "e1", status: "completed",
        content: [{ type: "diff", path: path.join(process.cwd(), "docs", "plan.md") }] },
      msgChunk("Saved the plan."),
    ]),
  });
  assert.deepEqual(out.filesReportedByEditTools, ["docs/plan.md"]);
});

// A tool_call frame that arrives already completed carries its diff on the tool_call itself.
test("a diff on a completed tool_call frame is reported", async () => {
  const client = stubClient("sess-done");
  client.prompt = async () => {
    client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "e1", kind: "edit", title: "File a.txt", status: "completed",
      content: [{ type: "diff", path: path.join(process.cwd(), "a.txt") }] } });
    client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "done" } } });
    return { stopReason: "end_turn" };
  };
  const out = await runDelegate({ spec: "task", workspace: process.cwd(), clientFactory: () => client });
  assert.deepEqual(out.filesReportedByEditTools, ["a.txt"]);
});

// agy 1.5.14 moves a shell command to the background once it outlasts the call's WaitMsBeforeAsync
// (a wait agy picks per command; about 12 s for this ping) and ends the turn:
// the execute tool_call never reaches a terminal status, and agy's only message arrives while it
// counts as running. Measured live (docs/captures/scenarios.jsonl, backgrounded-command): the
// bridge returned result "" with a warning that agy sent no message at all.
test("a turn that ends while a tool is still running returns agy's message about it", async () => {
  const out = await replayResult([
    { sessionUpdate: "tool_call", toolCallId: "t1", title: "ping -n 113 127.0.0.1", kind: "execute", status: "in_progress" },
    msgChunk("Running `ping -n 113 127.0.0.1` in the background; waiting for it to finish."),
  ]);
  assert.equal(out.result, "Running `ping -n 113 127.0.0.1` in the background; waiting for it to finish.");
  assert.equal(out.resultSource, "unfinished-tool");
  assert.ok(out.protocolWarnings.some((w) => /still running \(ping -n 113 127\.0\.0\.1\)/.test(w)), JSON.stringify(out.protocolWarnings));
  assert.ok(!out.protocolWarnings.some((w) => /without emitting any message/.test(w)));
});

test("a tool left running with no message still names the tool instead of reporting silence", async () => {
  const out = await replayResult([
    { sessionUpdate: "tool_call", toolCallId: "t1", title: "npm run build", kind: "execute", status: "in_progress" },
  ]);
  assert.equal(out.result, "");
  assert.equal(out.resultSource, "none");
  assert.ok(out.protocolWarnings.some((w) => /still running \(npm run build\)/.test(w)), JSON.stringify(out.protocolWarnings));
});

test("text sent while a tool ran is dropped once the tool finishes and a final message follows", async () => {
  const out = await replayResult([
    toolCall("t1", "in_progress"),
    msgChunk("Still working."),
    toolUpdate("t1", "completed"),
    msgChunk("Done."),
  ]);
  assert.equal(out.result, "Done.");
  assert.equal(out.resultSource, undefined);
  assert.equal(out.protocolWarnings, undefined);
});

// The same unfinished-call shape, captured live once through the bridge: agy put its clarifying
// question to ask_question and ended the turn waiting for the answer.
test("a question agy leaves open through ask_question comes back as the result", async () => {
  const question = "Which variable would you like to rename, and what should its new name be?\n- [1] Rename 'x' in a.js\n- [2] Rename 'y' in b.js";
  const out = await replayResult([
    { sessionUpdate: "tool_call", toolCallId: "q1", title: "Run ask_question", kind: "other", status: "in_progress" },
    msgChunk(question),
  ]);
  assert.equal(out.result, question);
  assert.equal(out.resultSource, "unfinished-tool");
  assert.ok(out.protocolWarnings.some((w) => /still running \(Run ask_question\)/.test(w) && /a resume answers/.test(w)));
});

test("what agy did before a steer stays in the result", async () => {
  const plan = { ArtifactMetadata: { Summary: "Notes" }, Content: "# Notes", Path: path.join(tmpdir(), "brain", "sess-before", "notes.md") };
  const out = await runDelegate({
    spec: "do it", workspace: process.cwd(),
    clientFactory: () => {
      const client = steeredStub("sess-before");
      const emit = (...updates) => { for (const update of updates) client.emit("update", { update }); };
      client.prompt = async () => {
        emit(
          { ...toolCall("e1"), kind: "edit" },
          { ...toolUpdate("e1", "completed"), content: [{ type: "diff", path: path.join(process.cwd(), "a.js"), newText: "x" }] },
          runCommand("c1", "npm test"), runCommand("c1", "npm test", "completed", 0),
          startDaemon("d1", "npm run dev"),
          { ...toolCall("w1", "completed"), kind: "edit", rawInput: plan },
          { sessionUpdate: "usage_update", used: 15, size: 1000 },
        );
        client.queueSteer(new Promise((resolve) => { setTimeout(() => { emit(msgChunk("Redirected.")); resolve({ stopReason: "end_turn" }); }, 20); }));
        return { stopReason: "end_turn" };
      };
      return client;
    },
  });
  assert.equal(out.result, "Redirected.");
  assert.deepEqual(out.filesReportedByEditTools, ["a.js"]);
  assert.deepEqual(out.execution.commands.map((c) => c.command), ["npm test", "npm run dev"]);
  assert.deepEqual(out.artifacts, [{ path: plan.Path, summary: "Notes" }]);
  assert.deepEqual(out.context, { used: 15, size: 1000 });
  assert.match(out.protocolWarnings.join(" "), /left a daemon running \(npm run dev\)/);
});

test("protocolWarnings come in one order: the turn's end, setup, attachments, frames, steers", async () => {
  const out = await runDelegate({
    spec: "do it", workspace: process.cwd(), contextFiles: ["missing.md"],
    clientFactory: () => {
      const client = steeredStub("sess-order");
      client.newSession = async () => { client.configOptions = agyOptions("gemini-4-neon", "high", "default", ["gemini-4-neon"]); return { sessionId: "sess-order" }; };
      client.prompt = async () => {
        client.failSteer(-32602, 10);
        for (const update of [startDaemon("d1", "npm run dev"), { ...toolUpdate("e1", "completed"), content: ["bad"] }]) client.emit("update", { update });
        return { stopReason: "end_turn" };
      };
      return client;
    },
  });
  const order = [/without emitting any message/, /left a daemon running/, /not offered on this account/, /contextFile skipped/, /malformed tool content/, /a steer was rejected/];
  assert.equal(out.protocolWarnings.length, order.length, JSON.stringify(out.protocolWarnings));
  order.forEach((pattern, i) => assert.match(out.protocolWarnings[i], pattern));
});

// Summed per field over whichever replies had it, a field one reply left out was a partial sum
// presented as the turn's. A reply with no usage at all (a prompt a steer settled before any
// model call finished, measured) counts nothing and does not thin out the fields.
test("summed usage keeps only fields every reply with usage reported", () => {
  assert.deepEqual(
    readUsage([{ inputTokens: 5, totalTokens: 5 }, undefined, { inputTokens: 7 }]),
    { scope: "turn", inputTokens: 12 },
  );
  assert.deepEqual(readUsage([{ inputTokens: 5, totalTokens: 5 }, {}]), { scope: "turn", inputTokens: 5, totalTokens: 5 });
  assert.equal(readUsage([undefined]), undefined);
});

// A breakdown field (cached, thought) a reply leaves out is zero for that reply; the totals that
// the caller compares against still need every reply.
test("summed usage keeps a breakdown field one reply left out", () => {
  assert.deepEqual(
    readUsage([{ inputTokens: 1, totalTokens: 1, thoughtTokens: 3 }, { inputTokens: 2, totalTokens: 2 }]),
    { scope: "turn", inputTokens: 3, thoughtTokens: 3, totalTokens: 3 },
  );
});

// The label was the newest tool's, so a command left open beside a later ask_question was named
// as the question.
test("the unfinished-tool warning names the open command, not a later question", async () => {
  const out = await runDelegate({
    spec: "run it", workspace: process.cwd(),
    clientFactory: () => {
      const client = stubClient("sess-two");
      client.prompt = async () => {
        client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "c1", name: "run_command", title: "npm test", status: "in_progress" } });
        client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "c2", name: "ask_question", title: "Ask a question", status: "pending" } });
        return { stopReason: "refusal" };
      };
      return client;
    },
  });
  const warning = (out.protocolWarnings ?? []).find((w) => /tool call still running/.test(w)) ?? "";
  assert.match(warning, /npm test/);
});

test("images agy generates during the turn are returned by path, not older ones or those it was sent", async () => {
  const sessionId = `sess-images-${process.pid}`;
  const dir = path.join(homedir(), ".gemini", "antigravity-cli", "brain", sessionId);
  mkdirSync(path.join(dir, ".user_uploaded"), { recursive: true });
  try {
    writeFileSync(path.join(dir, "old.png"), "");
    utimesSync(path.join(dir, "old.png"), 1, 1);
    const out = await runDelegate({
      spec: "draw", workspace: process.cwd(),
      clientFactory: () => {
        const client = stubClient(sessionId);
        client.prompt = async () => {
          for (const name of ["circle.jpg", "notes.md", ".user_uploaded/sent.png"]) writeFileSync(path.join(dir, name), "");
          return { stopReason: "end_turn" };
        };
        return client;
      },
    });
    assert.deepEqual(out.generatedImages, [path.join(dir, "circle.jpg")]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
