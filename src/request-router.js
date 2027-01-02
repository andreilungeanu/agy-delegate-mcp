import { formContent, readForm } from "./question-form.js";

/** @typedef {"auto" | "always"} Approvals */
// action is one line for a status or a warning; details is the rest of the command or the tool's input.
/** @typedef {{ action: string, details?: string }} Approval */
/** @typedef {"allow" | "refused" | "unanswered" | "cancelled" | "unavailable"} Answer */

// Both ends stay: the part that matters can be the last command of a long script.
/** @param {string} text @param {number} max @param {(missing: number) => string} gap */
function clip(text, max, gap) {
  return text.length <= max ? text : text.slice(0, max / 2) + gap(text.length - max) + text.slice(-max / 2);
}

// A command's title is its command line (measured, agy 1.6.7). All of it is the agent's text: shown, never acted on.
/** @param {any} params @returns {Approval} */
export function describeApproval(params) {
  const call = params?.toolCall ?? {};
  const input = call.rawInput ?? call.args;
  const action = clip(String(call.title || call.name || "a tool call").replace(/\s+/g, " ").trim(), 200, () => " [...] ");
  const details = Object.entries(input && typeof input === "object" ? input : {})
    .filter(([key, value]) => key !== "WaitMsBeforeAsync" && key !== "toolSummary" && key !== "toolAction" && value !== false && value != null && value !== action)
    .map(([key, value]) => { const text = typeof value === "string" ? value : JSON.stringify(value); return key === "CommandLine" ? text : `${key}: ${text}`; })
    .join("\n").trimEnd();
  return { action, ...(details ? { details: clip(details, 4000, (missing) => `\n[... ${missing} characters not shown ...]\n`) } : {}) };
}

/**
 * @param {{
 *   respond: (id: any, result: any) => void,
 *   respondError: (id: any, code: number, message: string) => void,
 *   approvals?: () => Approvals,
 *   ask?: (asks: import("./live-runs.js").Ask[], context: { toolCallId?: string }) => Promise<import("./live-runs.js").Reply[] | undefined>,
 *   onAnswer?: (approval: Approval, answer: Answer, toolCallId?: any) => void,
 *   turnOver?: AbortSignal,
 * }} deps
 */
export function createRequestRouter({ respond, respondError, approvals = () => "auto", ask, onAnswer, turnOver }) {
  return async function handle(id, method, params) {
    try {
      if (method === "session/request_permission") {
        const opts = params?.options || [];
        const toolCallId = params?.toolCall?.toolCallId;
        const once = opts.filter((o) => o.kind === "allow_once");
        let pick;
        if (ask && once.length > 1) {
          // Several ways to allow are a question's options.
          const names = once.map((o) => String(o.name ?? o.optionId));
          const reply = (await ask([{ question: String(params.toolCall?.title ?? "Which one?"), options: names }], { toolCallId }))?.[0];
          pick = once[names.indexOf(reply?.answer?.trim() ?? "")];
        } else if (ask && approvals() === "auto") {
          const approval = describeApproval(params);
          const reply = (await ask([approval], { toolCallId }))?.[0];
          let answer = /** @type {Answer} */ (turnOver?.aborted ? "cancelled" : !reply ? "unanswered" : reply.allow === true ? "allow" : "refused");
          // ACP has every request still open at a cancel answered `cancelled`, which is what no pick sends.
          // Once, either way: no standing rule.
          if (answer !== "cancelled") pick = opts.find((o) => o.kind === (answer === "allow" ? "allow_once" : "reject_once"));
          if (answer === "allow" && !pick) answer = "unavailable";
          onAnswer?.(approval, answer, toolCallId);
        } else if (!turnOver?.aborted) {
          // The allow kinds only: selecting a reject option would read as approving the denial.
          pick = opts.find((o) => o.kind === "allow_always") || once[0];
        }
        // No such option: answered cancelled rather than a selection with no optionId.
        if (!pick?.optionId) return respond(id, { outcome: { outcome: "cancelled" } });
        return respond(id, { outcome: { outcome: "selected", optionId: pick.optionId } });
      }
      if (method === "elicitation/create" && ask) {
        const fields = params?.mode === "form" ? readForm(params.requestedSchema) : null;
        if (!fields) return respond(id, { action: "decline" });
        const replies = await ask(fields.map((field) => field.ask), { toolCallId: params.toolCallId });
        return respond(id, replies ? { action: "accept", content: formContent(fields, replies.map((r) => /** @type {string} */ (r.answer))) } : { action: "cancel" });
      }
      return respondError(id, -32601, `Unhandled method: ${method}`);
    } catch (err) {
      // -32603, not -32000, which ACP reserves for auth_required.
      if (id != null) return respondError(id, -32603, `Router error: ${err?.message || err}`);
    }
  };
}
