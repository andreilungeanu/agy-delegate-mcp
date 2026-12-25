import { mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const KEEP_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Model and effort last set on each session. agy reopens a resumed session at its defaults (agy #1460,
 * measured on 1.6.4), so a resume that omits them re-applies these.
 * @typedef {{ model?: string, effort?: string }} SessionSettings
 */

/** What a disk that cannot be written leaves to this process. @type {Map<string, SessionSettings>} */
const memory = new Map();
let pruned = false;

const directory = () => path.join(homedir(), ".agy-delegate-mcp", "sessions");

/** One file per session, so servers running side by side never rewrite each other's. @param {string} sessionId */
function fileOf(sessionId) {
  return /^[\w-]+$/.test(sessionId) ? path.join(directory(), `${sessionId}.json`) : null;
}

/** @param {string} sessionId @returns {Promise<SessionSettings | undefined>} */
export async function recallSettings(sessionId) {
  const file = fileOf(sessionId);
  try {
    // The file first: another server may have run the session since this one did.
    const saved = JSON.parse(await readFile(/** @type {string} */ (file), "utf8"));
    const text = (/** @type {any} */ value) => (typeof value === "string" && value ? value : undefined);
    if (text(saved?.model)) return { model: saved.model, effort: text(saved.effort) };
  } catch {}
  return memory.get(sessionId);
}

/** Never rejects: a run does not fail over its record. @param {string} sessionId @param {SessionSettings} settings */
export async function recordSettings(sessionId, settings) {
  memory.set(sessionId, settings);
  const file = fileOf(sessionId);
  if (!file) return;
  try {
    await mkdir(directory(), { recursive: true });
    await writeFile(file, JSON.stringify(settings));
  } catch {
    return;
  }
  if (pruned) return;
  pruned = true;
  prune().catch(() => {});
}

async function prune() {
  for (const name of await readdir(directory())) {
    const file = path.join(directory(), name);
    if (name.endsWith(".json") && Date.now() - (await stat(file)).mtimeMs > KEEP_MS) await unlink(file);
  }
}
