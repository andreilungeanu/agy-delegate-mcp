import { children, spawnChild, stopChild } from "./proc.js";
import { launcherCall } from "./spawn.js";

const USAGE_PROBE_TIMEOUT_MS = 15_000;
/** A window with this share of its limit left, or less, is raised as a warning: 80% used. */
const WARN_REMAINING = 0.2;

/**
 * The account's quota from `agy usage --json`, which opens no session and calls no model. Null when agy
 * does not answer with it, as a version without the command does not.
 * @param {{ command: string, args?: string[], options?: any }} spawnSpec
 * @param {{ timeoutMs?: number, signal?: AbortSignal, registry?: import("./proc.js").ChildRegistry }} [opts]
 * @returns {Promise<any | null>}
 */
export function readAgyUsage(spawnSpec, { timeoutMs = USAGE_PROBE_TIMEOUT_MS, signal, registry = children } = {}) {
  if (signal?.aborted) return Promise.resolve(null);
  const { command, args } = launcherCall(spawnSpec, ["usage", "--json"]);
  // Unlike `agy acp`, this command starts agy's own update in the background (measured, agy 1.6.7).
  const env = { AGY_CLI_DISABLE_AUTO_UPDATE: "true", ...(spawnSpec.options?.env ?? process.env) };
  let child;
  try {
    child = spawnChild(command, args, { ...spawnSpec.options, env }, { stdio: ["ignore", "pipe", "ignore"] }, registry);
  } catch {
    return Promise.resolve(null);
  }
  if (!child) return Promise.resolve(null);
  return new Promise((resolve) => {
    let stdout = "";
    const finish = (/** @type {any} */ value) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      resolve(value);
    };
    const stop = () => {
      stopChild(child);
      finish(null);
    };
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    // A character can be split over two chunks.
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0) return finish(null);
      try { finish(JSON.parse(stdout)?.command?.data ?? null); } catch { finish(null); }
    });
  });
}

/**
 * Each model group's windows, by used percent as codex-delegate-mcp reports them. Warns on a window
 * at WARN_REMAINING or below.
 * @param {any} raw @param {string[]} warnings
 */
export function describeUsage(raw, warnings) {
  if (!Array.isArray(raw?.groups)) return null;
  const groups = [];
  for (const group of raw.groups) {
    const windows = [];
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      if (typeof bucket?.remaining_fraction !== "number" || typeof bucket.window !== "string") continue;
      const window = bucket.window === "weekly" ? "7d" : bucket.window;
      const remaining = bucket.remaining_fraction;
      // 100 only when nothing is left.
      const usedPercent = Math.min(Math.round((1 - remaining) * 100), remaining > 0 ? 99 : 100);
      // An unused window resets at the Unix epoch.
      const resetsAt = Date.parse(bucket.reset_time) > 0 ? bucket.reset_time : undefined;
      windows.push({ window, usedPercent, ...(resetsAt ? { resetsAt } : {}) });
      const until = resetsAt ? `; it resets at ${resetsAt}` : "";
      if (remaining <= 0) warnings.push(`agy's ${window} limit for ${group.name} is used up${until}.`);
      else if (remaining <= WARN_REMAINING) warnings.push(`agy's ${window} usage for ${group.name} is at ${usedPercent}%${until}.`);
    }
    if (windows.length) groups.push({ name: group.name, windows });
  }
  return groups.length ? { groups } : null;
}
