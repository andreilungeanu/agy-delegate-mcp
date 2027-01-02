import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export const MCP_WAIT_MS = 10000;
const POLL_MS = 250;

// agy serves its state on a local port it names only in its log, a file named after its start time and pid.
/** @param {number} pid @returns {Promise<string | undefined>} */
async function localPort(pid) {
  const dir = path.join(homedir(), ".gemini", "antigravity-cli", "log");
  // The newest: the system gives a pid out again.
  const name = (await readdir(dir)).filter((n) => n.startsWith("acp-server-") && n.endsWith(`-${pid}.log`)).sort().at(-1);
  return name && /listening on random port at (\d+) for HTTP\r?$/m.exec(await readFile(path.join(dir, name), "utf8"))?.[1];
}

/** @param {string} port @param {string} token @param {number} timeoutMs @returns {Promise<string[]>} */
async function startingServers(port, token, timeoutMs) {
  const reply = await fetch(`http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/GetMcpServerStates`, {
    method: "POST",
    headers: { "content-type": "application/json", "connect-protocol-version": "1", "x-antigravity-csrf-token": token },
    body: "{}",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const { states = [] } = /** @type {any} */ (await reply.json());
  return states.filter((s) => s.status === "MCP_SERVER_STATUS_PENDING").map((s) => s.spec.serverName);
}

/**
 * Waits for the MCP servers agy is still starting, and returns the names of those not ready in time. agy
 * documents none of what this reads, so anything unexpected ends the wait, with the last names it gave.
 * @param {{ pid?: number, token: string, waitMs: number, onWait: (names: string[]) => void }} opts
 * @returns {Promise<string[]>}
 */
export async function waitForMcpServers({ pid, token, waitMs, onWait }) {
  if (!pid) return [];
  const deadline = Date.now() + waitMs;
  /** @type {string[]} */
  let names = [];
  try {
    const port = await localPort(pid);
    if (!port) return [];
    for (let asked = 0; ; asked++) {
      names = await startingServers(port, token, Math.max(deadline - Date.now(), POLL_MS));
      if (!names.length || Date.now() >= deadline) return names;
      if (!asked) onWait(names);
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  } catch {
    return names;
  }
}
