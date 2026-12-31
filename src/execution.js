// The newest commands, where a test run usually lands, plus older ones that failed.
export const RECENT_COMMANDS = 8;
export const OLDER_FAILED_COMMANDS = 5;
const MAX_COMMAND_CHARS = 150;

const commandFailed = (c) => (c.exitCode !== undefined && c.exitCode !== 0) || (c.status !== undefined && c.status !== "completed");

// agy reports a non-zero exit as completed, so exitCode is the outcome. agy's own files (the plan)
// are reported as plan and artifacts instead.
export function executionSummary(records) {
  const calls = [...records.values()].filter((r) => !r.artifact);
  if (!calls.length) return undefined;
  // A Map, so a kind such as "constructor" or "__proto__" is counted, not read off Object.
  const kinds = new Map();
  for (const r of calls) kinds.set(r.kind || "other", (kinds.get(r.kind || "other") ?? 0) + 1);
  // Keyed by the full text, so two commands sharing a truncated prefix stay apart. Re-inserting
  // moves a command to its last run.
  /** @type {Map<string, { runs: number, exitCode?: number, status?: string }>} */
  const byText = new Map();
  for (const r of calls) {
    if (r.kind !== "execute") continue;
    const text = String(r.command ?? r.title ?? "");
    const runs = (byText.get(text)?.runs ?? 0) + 1;
    byText.delete(text);
    byText.set(text, { runs, exitCode: r.exitCode, status: r.status });
  }
  const all = [...byText].map(([text, c]) => ({ text, ...c }));
  const recent = all.slice(-RECENT_COMMANDS);
  const olderFailed = all.slice(0, -RECENT_COMMANDS).filter(commandFailed).slice(-OLDER_FAILED_COMMANDS);
  const listed = [...olderFailed, ...recent].map((c) => ({
    command: c.text.length > MAX_COMMAND_CHARS ? c.text.slice(0, MAX_COMMAND_CHARS) + "…" : c.text,
    ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}),
    ...(c.status !== undefined && c.status !== "completed" ? { status: c.status } : {}),
    ...(c.runs > 1 ? { runs: c.runs } : {}),
  }));
  /** @type {{ toolCalls: Record<string, number>, commands?: any[], commandsOmitted?: number }} */
  const out = { toolCalls: Object.fromEntries(kinds) };
  if (listed.length) out.commands = listed;
  if (all.length > listed.length) out.commandsOmitted = all.length - listed.length;
  return out;
}
