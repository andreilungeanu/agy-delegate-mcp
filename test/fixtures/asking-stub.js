// A fake agy whose prompt is the script of what it does: "ask" sends a form and waits for its reply,
// "run" asks permission for a command and ends the turn there when refused, "rerun" asks for the first step's
// again, "hang" never ends the turn,
// "exit" ends the process 0.6 s later. The turn's answer is a JSON record of
// the replies. Frames as agy 1.6.7 sends them.
import process from "node:process";
import readline from "node:readline";

const SID = "sess-asks";
const replies = [];
let prompts = 0, cancelled = false, waiting, caps;

const out = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
const update = (u) => out({ method: "session/update", params: { sessionId: SID, update: u } });
const say = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

async function ask(n) {
  const toolCallId = `call_${n}`, question = `Name for step ${n}?`, colors = "Which colors?";
  say(`Before step ${n}.`);
  update({ sessionUpdate: "tool_call", toolCallId, title: "Run ask_question", name: "ask_question", kind: "other", status: "pending",
    rawInput: { questions: [{ question, options: ["(Recommended) alpha", "beta"] }, { question: colors, options: ["red", "green, dark"], is_multi_select: true }] } });
  if (!caps?.elicitation?.form) return false;
  out({ id: 9000 + n, method: "elicitation/create", params: { sessionId: SID, toolCallId, mode: "form", message: "The agent has 2 questions.", requestedSchema: { type: "object", properties: {
    q1: { type: "string", title: question, oneOf: [{ const: "1", title: "(Recommended) alpha" }, { const: "2", title: "beta" }] },
    q1_other: { type: "string", title: "Other" },
    q2: { type: "array", title: colors, items: { anyOf: [{ const: "1", title: "red" }, { const: "2", title: "green, dark" }] } },
    q2_other: { type: "string", title: "Other" },
  } } } });
  replies.push(await new Promise((resolve) => { waiting = resolve; }));
  waiting = undefined;
  update({ sessionUpdate: "tool_call_update", toolCallId, status: cancelled ? "failed" : "completed" });
  return true;
}

async function run(n, step = n) {
  const toolCallId = `call_${n}`, CommandLine = `git push --force origin step-${step}`;
  const toolCall = { toolCallId, title: CommandLine, name: "run_command", kind: "execute", status: "pending", rawInput: { CommandLine, WaitMsBeforeAsync: 5000, toolSummary: "Push" } };
  say(`Before step ${n}.`);
  update({ sessionUpdate: "tool_call", ...toolCall });
  out({ id: 9000 + n, method: "session/request_permission", params: { sessionId: SID, toolCall, options: [
    { optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" },
  ] } });
  const reply = await new Promise((resolve) => { waiting = resolve; });
  waiting = undefined;
  replies.push(reply);
  const allowed = reply.outcome?.optionId === "allow";
  update({ sessionUpdate: "tool_call_update", toolCallId, status: allowed ? "completed" : "failed" });
  return allowed;
}

async function play(id, steps) {
  prompts += 1;
  for (const [i, step] of steps.entries()) {
    if (step === "hang") return;
    if (step === "exit") return void setTimeout(() => process.exit(1), 600);
    if (cancelled) break;
    if (!await (step === "run" ? run(i + 1) : step === "rerun" ? run(i + 1, 1) : ask(i + 1))) return out({ id, result: { stopReason: "end_turn" } });
  }
  say(JSON.stringify({ prompts, replies }));
  out({ id, result: { stopReason: cancelled ? "cancelled" : "end_turn" } });
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (!m.method) return void waiting?.(m.result);
  // A cancel closes the form without waiting for its reply.
  if (m.method === "session/cancel") { cancelled = true; return void waiting?.({ action: "closed" }); }
  if (m.method === "session/prompt") {
    if (waiting) return out({ id: m.id, error: { code: -32603, message: "the running prompt is waiting for a permission or question answer" } });
    return void play(m.id, m.params.prompt[0].text.split(" "));
  }
  if (m.method === "initialize") caps = m.params.clientCapabilities;
  const results = { initialize: { protocolVersion: 1, agentCapabilities: {} }, "session/new": { sessionId: SID, ...(process.env.ASKING_STUB_MODES ? { modes: { currentModeId: "default", availableModes: process.env.ASKING_STUB_MODES.split(" ").map((id) => ({ id, name: id })) } } : {}) } };
  if (m.id !== undefined) out({ id: m.id, result: results[m.method] ?? {} });
});
