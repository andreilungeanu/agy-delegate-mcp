import path from "node:path";
import { AcpClient, GRACEFUL_STOP_MS } from "./acp-client.js";
import { nativePath } from "./paths.js";
import { SessionSupervisor } from "./session-supervisor.js";

const TIMEOUT_MS = 20_000;
const MAX_SESSIONS = 20;

/**
 * agy's sessions opened in a workspace, newest first. agy matches that exact folder.
 * @param {{ workspace: string, clientFactory?: (opts: any) => any, timeoutMs?: number, signal?: AbortSignal }} opts
 */
export async function listSessions({ workspace, clientFactory = (opts) => new AcpClient(opts), timeoutMs = TIMEOUT_MS, signal }) {
  const cwd = path.resolve(nativePath(workspace));
  const client = clientFactory({});
  const supervisor = new SessionSupervisor(client, { handshakeMs: timeoutMs });
  const onAbort = () => supervisor.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const listed = await supervisor.supervise(async () => {
      if (signal?.aborted) return supervisor.abort();
      await client.start();
      await client.initialize();
      return client.listSessions({ cwd });
    });
    // agy gives a session with no recorded folder the caller's, and the year 1 as its date (measured, agy 1.6.7).
    const sessions = (Array.isArray(listed?.sessions) ? listed.sessions : [])
      .filter((s) => typeof s?.sessionId === "string" && Date.parse(s.updatedAt) > 0)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .map(({ sessionId, title, updatedAt }) => ({ sessionId, ...(title ? { title } : {}), updatedAt }));
    return { workspace: cwd, sessions: sessions.slice(0, MAX_SESSIONS), ...(sessions.length > MAX_SESSIONS ? { omitted: sessions.length - MAX_SESSIONS } : {}) };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await client.stop({ graceMs: signal?.aborted ? 0 : GRACEFUL_STOP_MS });
  }
}
