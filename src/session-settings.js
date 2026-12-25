import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_MS = 90 * DAY_MS;

/**
 * Model and effort last set on each session. agy reopens a resumed session at its defaults (agy #1460,
 * measured on 1.6.4), so a resume that omits them re-applies these.
 * @typedef {{ model?: string, effort?: string }} SessionSettings
 */

/** Only the records the disk did not take, so an entry is newer than its file. @type {Map<string, SessionSettings>} */
const memory = new Map();
let prunedAt = 0;

const directory = () => path.join(homedir(), ".agy-delegate-mcp", "sessions");

/** One file per session, so servers running side by side never rewrite each other's. @param {string} sessionId */
function fileOf(sessionId) {
  return /^[\w-]+$/.test(sessionId) ? path.join(directory(), `${sessionId}.json`) : null;
}

/** @param {string} sessionId @returns {Promise<SessionSettings | undefined>} */
export async function recallSettings(sessionId) {
  const file = fileOf(sessionId);
  if (memory.has(sessionId) || !file) return memory.get(sessionId);
  try {
    if (await isExpired(file)) return undefined;
    const saved = JSON.parse(await readFile(file, "utf8"));
    const text = (/** @type {any} */ value) => (typeof value === "string" && value ? value : undefined);
    if (text(saved?.model)) return { model: saved.model, effort: text(saved.effort) };
  } catch {}
  return undefined;
}

/** Never rejects: a run does not fail over its record. @param {string} sessionId @param {SessionSettings} settings */
export async function recordSettings(sessionId, settings) {
  memory.set(sessionId, settings);
  const file = fileOf(sessionId);
  if (!file) return;
  // Renamed into place, so another server never reads a half-written record.
  const draft = `${file}.${randomUUID()}.tmp`;
  try {
    await mkdir(directory(), { recursive: true });
    await writeFile(draft, JSON.stringify(settings));
    await rename(draft, file);
  } catch {
    await unlink(draft).catch(() => {});
    return;
  }
  if (memory.get(sessionId) === settings) memory.delete(sessionId);
  if (Date.now() - prunedAt < DAY_MS) return;
  prunedAt = Date.now();
  prune().catch(() => {});
}

/** @param {string} file */
async function isExpired(file) {
  return Date.now() - (await stat(file)).mtimeMs > KEEP_MS;
}

async function prune() {
  for (const name of await readdir(directory())) {
    const file = path.join(directory(), name);
    // One file another server just removed does not end the sweep.
    try { if (await isExpired(file)) await unlink(file); } catch {}
  }
}
