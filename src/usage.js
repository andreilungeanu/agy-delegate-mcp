import { children, spawnChild, stopChild } from "./proc.js";
import { launcherCall } from "./spawn.js";

const USAGE_PROBE_TIMEOUT_MS = 15_000;
/** A window at or above this share of its limit is raised as a warning. */
const USAGE_WARN_PERCENT = 80;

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
  let child;
  try {
    child = spawnChild(command, args, spawnSpec.options, { stdio: ["ignore", "pipe", "ignore"] }, registry);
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
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.on("error", () => finish(null));
    child.on("close", () => {
      try { finish(JSON.parse(stdout)?.command?.data ?? null); } catch { finish(null); }
    });
  });
}

/**
 * Each model group's windows, by used percent as codex-delegate-mcp reports them. Warns on a window at
 * USAGE_WARN_PERCENT or above.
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
      const usedPercent = Math.round((1 - bucket.remaining_fraction) * 100);
      const resetsAt = typeof bucket.reset_time === "string" ? bucket.reset_time : undefined;
      windows.push({ window, usedPercent, ...(resetsAt ? { resetsAt } : {}) });
      const until = resetsAt ? `; it resets at ${resetsAt}` : "";
      // The exact share: 99.6% rounds to 100 with quota left.
      if (bucket.remaining_fraction <= 0) warnings.push(`agy's ${window} limit for ${group.name} is used up${until}.`);
      else if (usedPercent >= USAGE_WARN_PERCENT) warnings.push(`agy's ${window} usage for ${group.name} is at ${usedPercent}%${until}.`);
    }
    if (windows.length) groups.push({ name: group.name, windows });
  }
  return groups.length ? { groups } : null;
}
