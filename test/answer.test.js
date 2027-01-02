import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import { z } from "zod";
import { createLiveRuns } from "../src/live-runs.js";
import { createTaskStore } from "../src/tasks.js";
import { delegateFailureShape, delegateOutputShape, waitingOutputShape } from "./output-shapes.js";
import { payload } from "./fixtures/server-helpers.js";
import { connectRaw, isAlive, realOver, waitForTask, waitUntil } from "./fixtures/raw-host.js";

const SID = "sess-asks";
const HOSTS = [["a blocking host", false], ["a host with MCP tasks", true]];
const questions = (step) => [
  { question: `Name for step ${step}?`, options: ["alpha", "beta"], recommended: "alpha" },
  { question: "Which colors?", options: ["red", "green, dark"], multiSelect: true },
];
const asks = (step, from) => questions(step).map((question, i) => ({ id: `q${from + i}`, ...question }));
const both = (from, name = "beta", colors = "red") => [{ id: `q${from}`, answer: name }, { id: `q${from + 1}`, answer: colors }];

// A host over the asking agent. Each call resolves to the tool result, read from its task if it got one.
async function connect(tasks, { extra, runs = createLiveRuns({ askCount: 0 }), store = createTaskStore() } = {}) {
  const pids = [];
  const raw = await connectRaw({ runDelegate: realOver("asking-stub.js", extra, pids), tasks: store, runs, forceGraceMs: 100 });
  const request = (name, args) => raw.send("tools/call", { name, arguments: args }, { tasks });
  const tool = async (name, args) => {
    const { result } = await request(name, args).reply;
    return result.resultType === "task" ? { taskId: result.taskId, ...(await waitForTask(raw, result.taskId)).result } : result;
  };
  return {
    raw, pids, request, tool,
    delegate: (spec, args) => tool("delegate", { workspace: process.cwd(), spec, ...args }),
    answer: (replies, sessionId = SID) => tool("answer", { sessionId, replies }),
    agentGone: () => waitUntil(() => !pids.some(isAlive)),
  };
}

for (const [host, tasks] of HOSTS) {
  test(`${host} answers two rounds of questions inside one turn`, async () => {
    const { raw, pids, delegate, answer } = await connect(tasks);
    try {
      const first = await delegate("ask ask");
      assert.deepEqual(z.object(waitingOutputShape).strict().parse(payload(first)), { status: "waiting", sessionId: SID, asks: asks(1, 1), result: "Before step 1." });
      assert.deepEqual(payload(await answer(both(1), first.taskId)), { status: "waiting", sessionId: SID, asks: asks(2, 3), result: "Before step 2." });
      const out = payload(await answer(both(3, "delta", "green, dark, purple")));
      z.object(delegateOutputShape).strict().parse(out);
      assert.deepEqual(JSON.parse(out.result), { prompts: 1, replies: [
        { action: "accept", content: { q1: "2", q2: ["1"] } },
        { action: "accept", content: { q1_other: "delta", q2: ["2"], q2_other: "purple" } },
      ] });
      assert.equal(out.questions, undefined);
      assert.equal(pids.length, 1);
    } finally {
      await raw.close();
    }
  });

  test(`${host} can cancel a turn that waits, by session or task id, and a late answer gets its result`, async () => {
    const { raw, delegate, answer, tool, agentGone } = await connect(tasks);
    try {
      const { taskId } = await delegate("ask");
      assert.deepEqual(payload(await tool("cancel", { sessionId: taskId ?? SID })), { status: "cancelled", sessionId: SID });
      assert.equal((await delegate("carry on", { resumeSessionId: SID })).content[0].text, `delegate failed [session-waiting]: session ${SID} is still stopping after the cancel. Retry in a few seconds.`);
      assert.ok(await agentGone(), "a cancelled turn ends without an answer");
      const out = payload(await answer(both(1)));
      assert.equal(out.cancelRequested, true);
      assert.equal(out.stopReason, "cancelled");
      assert.deepEqual(out.questions, questions(1));
      assert.match((await answer(both(1))).content[0].text, /^answer failed \[not-waiting\]/);
    } finally {
      await raw.close();
    }
  });

  test(`${host} stops the agent by cancelling the answer that follows its turn`, async () => {
    const { raw, delegate, request, agentGone } = await connect(tasks);
    try {
      await delegate("ask hang");
      const call = request("answer", { sessionId: SID, replies: both(1) });
      if (tasks) await raw.send("tasks/cancel", { taskId: (await call.reply).result.taskId }).reply;
      else raw.cancelRequest(call.id);
      assert.ok(await agentGone());
    } finally {
      await raw.close();
    }
  });
}

const action = (n) => `git push --force origin step-${n}`;
for (const [host, tasks] of HOSTS) {
  test(`${host} allows an action, and agy's turn goes on`, async () => {
    const { raw, pids, delegate, answer } = await connect(tasks);
    try {
      const first = await delegate("run ask");
      assert.deepEqual(z.object(waitingOutputShape).strict().parse(payload(first)), { status: "waiting", sessionId: SID, asks: [{ id: "a1", action: action(1) }], result: "Before step 1." });
      assert.deepEqual(payload(await answer([{ id: "a1", allow: true }], first.taskId)).asks, asks(2, 2));
      const out = payload(await answer(both(2)));
      z.object(delegateOutputShape).strict().parse(out);
      assert.deepEqual(JSON.parse(out.result).replies[0], { outcome: { outcome: "selected", optionId: "allow" } });
      assert.deepEqual(out.approvedActions, [action(1)]);
      assert.equal(pids.length, 1);
    } finally {
      await raw.close();
    }
  });
}

test("a refused action does not run, and the result says so", async () => {
  const { raw, delegate, answer } = await connect(false);
  try {
    await delegate("run");
    const out = payload(await answer([{ id: "a1", allow: false }]));
    assert.equal(out.approvedActions, undefined);
    assert.equal(out.execution.commands[0].status, "failed");
    assert.deepEqual(out.protocolWarnings, [`Not approved: ${action(1)}, because it was refused. Do it yourself only if the user agrees.`]);
  } finally {
    await raw.close();
  }
});

test("an action allowed and then refused is reported as both", async () => {
  const { raw, delegate, answer } = await connect(false);
  try {
    await delegate("run rerun");
    await answer([{ id: "a1", allow: true }]);
    const out = payload(await answer([{ id: "a2", allow: false }]));
    assert.deepEqual(out.approvedActions, [action(1)]);
    assert.ok(out.protocolWarnings.includes(`Not approved again: ${action(1)}, because it was refused. Do it yourself only if the user agrees.`));
  } finally {
    await raw.close();
  }
});

test("an action nobody answers in time is refused", async () => {
  const { raw, delegate, answer, agentGone } = await connect(false, { runs: createLiveRuns({ askCount: 0, waitMs: 100 }) });
  try {
    await delegate("run");
    assert.ok(await agentGone());
    const out = payload(await answer([{ id: "a1", allow: true }]));
    assert.equal(out.approvedActions, undefined);
    assert.equal(out.execution.commands[0].status, "failed");
    assert.ok(out.protocolWarnings.some((w) => w.startsWith(`Not approved: ${action(1)}, because nobody answered in time`)));
  } finally {
    await raw.close();
  }
});

test("a turn cancelled while an action waits does not run it", async () => {
  const { raw, delegate, answer, tool, agentGone } = await connect(false);
  try {
    await delegate("run");
    await tool("cancel", { sessionId: SID });
    assert.ok(await agentGone());
    const out = payload(await answer([{ id: "a1", allow: true }]));
    assert.equal(out.cancelRequested, true);
    assert.ok(out.protocolWarnings.some((w) => w.startsWith(`Not approved: ${action(1)}, because the turn ended first`)));
  } finally {
    await raw.close();
  }
});

test("approvals always runs every action unasked, and still hands back a question", async () => {
  const { raw, delegate, answer } = await connect(false);
  try {
    assert.deepEqual(payload(await delegate("run ask", { approvals: "always" })).asks, asks(2, 1));
    const out = payload(await answer(both(1)));
    assert.equal(JSON.parse(out.result).replies[0].outcome.optionId, "allow");
    assert.equal(out.approvedActions, undefined);
  } finally {
    await raw.close();
  }
});

test("AGY_DELEGATE_ALWAYS_APPROVE=1 or true runs actions unasked whatever the call says, and anything else keeps asking", async () => {
  try {
    for (const [value, first] of [["1", "q1"], [" True ", "q1"], ["0", "a1"], ["", "a1"]]) {
      process.env.AGY_DELEGATE_ALWAYS_APPROVE = value;
      const { raw, delegate } = await connect(false);
      try {
        assert.equal(payload(await delegate("run ask", { approvals: "auto" })).asks[0].id, first, JSON.stringify(value));
      } finally {
        await raw.close();
      }
    }
  } finally {
    delete process.env.AGY_DELEGATE_ALWAYS_APPROVE;
  }
});

test("outside agy's auto mode actions run unasked, with a warning where it offers none, and a question still comes back", async () => {
  try {
    for (const [modes, mode, asksFirst, approvals] of [["default plan", "agent", false], ["default plan", "agent", false, "always"], ["default plan", "plan", false], ["default plan auto", "plan", false], ["default plan auto", "agent", true]]) {
      process.env.ASKING_STUB_MODES = modes;
      const { raw, delegate, answer } = await connect(false);
      try {
        const first = payload(await delegate("run ask", { mode, approvals }));
        if (asksFirst) { assert.equal(first.asks[0].action, action(1)); continue; }
        assert.deepEqual(first.asks, asks(2, 1));
        const out = payload(await answer(both(1)));
        assert.equal(JSON.parse(out.result).replies[0].outcome.optionId, "allow");
        assert.equal(!!out.protocolWarnings?.some((w) => w.startsWith("agy offers no auto mode here")), !modes.includes("auto"));
      } finally {
        await raw.close();
      }
    }
  } finally {
    delete process.env.ASKING_STUB_MODES;
  }
});

test("an action takes allow and no text, and a wrong reply sends nothing", async () => {
  const { raw, delegate, answer } = await connect(false);
  try {
    await delegate("run");
    for (const [reply, problem] of [[{ answer: "yes" }, "a1 needs allow"], [{ allow: true, answer: "but not main" }, "a1 takes no answer"]]) {
      assert.equal((await answer([{ id: "a1", ...reply }])).content[0].text, `answer failed [invalid-replies]: ${problem}. Nothing was sent to agy; reply again.`);
    }
    assert.deepEqual(payload(await answer([{ id: "a1", allow: true }])).approvedActions, [action(1)]);
  } finally {
    await raw.close();
  }
});

test("a server started anew gives other ids, so a reply to the old one fits nothing", async () => {
  const askedId = async () => {
    const { content } = await createLiveRuns({ gatherMs: 0 }).start(({ ask }) => ask([questions(1)[0]], {}), { onProgress() {} });
    return JSON.parse(content[0].text).asks[0].id;
  };
  const [first, second] = [await askedId(), await askedId()];
  assert.match(first, /^q\d+$/);
  assert.notEqual(first, second);
});

test("two turns waiting on one session each take their own answers", async () => {
  const { raw, delegate, answer } = await connect(false);
  try {
    const waiting = (await Promise.all([delegate("ask"), delegate("ask")])).map(payload);
    assert.deepEqual(waiting.flatMap(({ asks }) => asks.map(({ id }) => id)).sort(), ["q1", "q2", "q3", "q4"]);
    for (const [i, { asks: [{ id }] }] of waiting.entries()) {
      const out = payload(await answer(both(Number(id.slice(1)), ["first's", "second's"][i])));
      assert.equal(JSON.parse(out.result).replies[0].content.q1_other, ["first's", "second's"][i]);
    }
  } finally {
    await raw.close();
  }
});

test("an id nobody gave out is checked against the turn that still waits, not one already at work", async () => {
  const { raw, delegate, answer, request } = await connect(false);
  try {
    await delegate("ask");
    await delegate("ask hang");
    request("answer", { sessionId: SID, replies: both(3) });
    assert.equal((await answer([{ id: "q9", answer: "x" }])).content[0].text, "answer failed [invalid-replies]: q1 needs answer; q2 needs answer; q9 is not open. Nothing was sent to agy; reply again.");
    assert.equal(payload(await answer(both(1))).status, undefined);
  } finally {
    await raw.close();
  }
});

// The run's own timer keeps no process alive, and on Linux nothing else does here.
async function heldOpen(promise) {
  const timer = setTimeout(() => {}, 10_000);
  try { return await promise; } finally { clearTimeout(timer); }
}

test("a reply that takes up a turn already decided hears so, and a cancel then leaves its result", { timeout: 10_000 }, async () => {
  const runs = createLiveRuns({ askCount: 0, waitMs: 20, gatherMs: 1 });
  const call = { onProgress() {} };
  let decided;
  const ended = new Promise((resolve) => { decided = resolve; });
  await runs.start(async ({ ask, onPromptSent, onTurnEnd }) => {
    onPromptSent(SID);
    await ask([{ question: "Which?", options: [] }], {});
    onTurnEnd();
    decided();
    return new Promise(() => {});
  }, call);
  await heldOpen(ended);
  let told = false;
  runs.reply(SID, [{ id: "q1", answer: "Red" }], { ...call, onTurnEnd: () => { told = true; } });
  await null;
  assert.equal(told, true);
});

test("an id nobody gave out takes no result from a turn that is still stopping", { timeout: 10_000 }, async () => {
  const runs = createLiveRuns({ askCount: 0, waitMs: 20, gatherMs: 1 });
  const call = { onProgress() {} };
  let unanswered, stop;
  const closed = new Promise((resolve) => { unanswered = resolve; });
  const stopped = new Promise((resolve) => { stop = resolve; });
  await runs.start(async ({ ask, onPromptSent }) => {
    onPromptSent(SID);
    await ask([questions(1)[0]], {});
    unanswered();
    return stopped;
  }, call);
  await heldOpen(closed);
  await assert.rejects(runs.reply(SID, [{ id: "q9", answer: "Red" }], call), /^Error: q9 is not open\. The turn ended; reply to q1 for its result\.$/);
  const kept = runs.reply(SID, [{ id: "q1", answer: "Red" }], call);
  stop("its result");
  assert.equal(await kept, "its result");
});

test("an id nobody gave out, or none, takes no kept result", async () => {
  const { raw, delegate, answer, agentGone } = await connect(false, { runs: createLiveRuns({ askCount: 0, waitMs: 50 }) });
  try {
    const ids = (await Promise.all([delegate("ask"), delegate("ask")])).map((out) => payload(out).asks[0].id);
    assert.ok(await agentGone());
    for (const [replies, problem] of [[[{ id: "q9", answer: "x" }], "q9 is not open"], [[], "replies is empty"]]) {
      assert.equal((await answer(replies)).content[0].text, `answer failed [invalid-replies]: ${problem}. The turn ended; reply to q1 or q2 or q3 or q4 for its result.`);
    }
    for (const id of ids) assert.ok(payload(await answer(both(Number(id.slice(1))))).questions);
    assert.match((await answer([{ id: "q9", answer: "x" }])).content[0].text, /^answer failed \[not-waiting\]/);
  } finally {
    await raw.close();
  }
});

test("an answer that misses, repeats or invents an id sends nothing, and the turn keeps waiting", async () => {
  const { raw, delegate, answer } = await connect(false);
  try {
    await delegate("ask");
    for (const [replies, problem] of [
      [[{ id: "q1", answer: "beta" }], "q2 needs answer"],
      [both(1, " "), "q1 needs answer"],
      [[{ id: "q1", answer: "beta", allow: false }, both(1)[1]], "q1 takes no allow"],
      [[...both(1), { id: "q3", answer: "x" }], "q3 is not open"],
      [[...both(1), { id: "q1", answer: "x" }], "an id has more than one reply"],
    ]) assert.equal((await answer(replies)).content[0].text, `answer failed [invalid-replies]: ${problem}. Nothing was sent to agy; reply again.`);
    assert.equal(JSON.parse(payload(await answer(both(1))).result).replies.length, 1);
  } finally {
    await raw.close();
  }
});

test("a task id still names its turn when the task ended over an hour ago", async () => {
  let later = 0;
  const { raw, delegate, tool, agentGone } = await connect(true, { store: createTaskStore({ now: () => Date.now() + later }) });
  try {
    const { taskId } = await delegate("ask");
    later = 2 * 60 * 60 * 1000;
    assert.deepEqual(payload(await tool("steer", { sessionId: taskId, message: "go left" })), { status: "waiting", sessionId: SID });
    assert.deepEqual(payload(await tool("cancel", { sessionId: taskId })), { status: "cancelled", sessionId: SID });
    assert.ok(await agentGone());
    assert.deepEqual(payload(await tool("cancel", { sessionId: taskId })), { status: "not-running", sessionId: SID });
  } finally {
    await raw.close();
  }
});

test("a session whose turn waits takes an answer, not a second delegate or a steer", async () => {
  const { raw, pids, delegate, answer, tool } = await connect(true);
  try {
    const { taskId } = await delegate("ask");
    for (const id of [SID, taskId]) {
      assert.match((await delegate("carry on", { resumeSessionId: id })).content[0].text, /^delegate failed \[session-waiting\]: session sess-asks /);
      assert.deepEqual(payload(await tool("steer", { sessionId: id, message: "go left" })), { status: "waiting", sessionId: SID });
    }
    assert.equal(pids.length, 1);
    assert.equal(payload(await answer(both(1))).protocolWarnings, undefined);
  } finally {
    await raw.close();
  }
});

test("with no answer in time the turn is stopped, and a late answer gets the questions back", async () => {
  const { raw, delegate, answer, agentGone } = await connect(false, { runs: createLiveRuns({ askCount: 0, waitMs: 100 }) });
  try {
    await delegate("ask ask");
    assert.ok(await agentGone());
    const out = payload(await answer(both(1)));
    z.object(delegateOutputShape).strict().parse(out);
    assert.equal(out.stopReason, "cancelled");
    assert.equal(out.cancelRequested, undefined);
    assert.deepEqual(out.questions, questions(1));
    assert.ok(out.protocolWarnings.some((w) => w.startsWith("nobody answered agy's question in time")));
  } finally {
    await raw.close();
  }
});

test("a turn that fails while it waits hands its failure to the next answer", async () => {
  const { raw, delegate, answer, agentGone } = await connect(false, { extra: { hardCapMs: 1500 } });
  try {
    assert.equal(payload(await delegate("ask")).status, "waiting");
    assert.ok(await agentGone());
    assert.match((await answer(both(1))).content[0].text, /^delegate failed \[hard-cap\]/);
  } finally {
    await raw.close();
  }
});

test("a turn that fails says what was approved and what agy still asked", async () => {
  const failed = async (out) => z.object(delegateFailureShape).strict().parse(JSON.parse(out.content[1].text));
  const { raw, delegate, answer } = await connect(false, { extra: { hardCapMs: 1500 } });
  try {
    await delegate("run ask");
    await answer([{ id: "a1", allow: true }]);
    await new Promise((resolve) => setTimeout(resolve, 1600));
    const { approvedActions, questions: open } = await failed(await answer(both(2)));
    assert.deepEqual([approvedActions, open], [[action(1)], questions(2)]);
  } finally {
    await raw.close();
  }
  const other = await connect(false);
  try {
    await other.delegate("run rerun exit");
    await other.answer([{ id: "a1", allow: true }]);
    const { approvedActions, protocolWarnings } = await failed(await other.answer([{ id: "a2", allow: true }]));
    assert.deepEqual([approvedActions, protocolWarnings], [[action(1)], undefined]);
  } finally {
    await other.raw.close();
  }
});

test("an agy that sends no form ends its turn on the question, which the result carries", async () => {
  const { raw, delegate } = await connect(false, { extra: { ask: undefined } });
  try {
    assert.deepEqual(payload(await delegate("ask")).questions, questions(1));
  } finally {
    await raw.close();
  }
});
