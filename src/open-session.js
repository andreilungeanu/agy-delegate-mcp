import { makeError, rpcNote } from "./errors.js";
import { resolveEffort } from "./model-options.js";

// agy answers a resume of an unknown id and a failed read of a real one with the same -32603.
// session/list settles it: only an id missing from it justifies a fresh session.
async function sessionExists(client, sessionId) {
  try {
    const listed = await client.listSessions();
    if (!Array.isArray(listed?.sessions)) return undefined;
    return listed.sessions.some((s) => s?.sessionId === sessionId);
  } catch {
    return undefined;
  }
}

// agy fails a session/new with this -32603 when agy processes start at the same time; on the same
// process a second request 500 ms later opened the session (measured, agy 1.5.15).
const STARTUP_RACE = /^Failed to start Antigravity conversation(:|$)/;
export const SESSION_RETRY_MS = 500;

async function newSession(client, workspace, retryMs) {
  try {
    return await client.newSession(workspace);
  } catch (err) {
    if (err?.reason || err?.code !== -32603 || !STARTUP_RACE.test(err?.message ?? "")) throw err;
    await new Promise((resolve) => setTimeout(resolve, retryMs));
    // After a cancel the wire has left setup, and the client refuses this without sending it.
    return client.newSession(workspace);
  }
}

export async function openSession(client, resumeSessionId, workspace, retryMs) {
  if (!resumeSessionId) return newSession(client, workspace, retryMs);
  try {
    await client.resumeSession(resumeSessionId, workspace);
    return { sessionId: resumeSessionId };
  } catch (err) {
    if ((await sessionExists(client, resumeSessionId)) !== false) {
      throw makeError(
        "resume-failed",
        `session ${resumeSessionId} could not be resumed: ${err?.message || String(err)}${rpcNote(err)}.`
        + ` The session was not resumed and no fresh session was started — retry, or omit`
        + ` resumeSessionId to start fresh deliberately.`
      );
    }
    // Kept, so the caller can tell a stale id from a mistyped one.
    const fresh = await newSession(client, workspace, retryMs);
    return { ...fresh, resumeError: `agy has no session ${resumeSessionId}` };
  }
}

// agy leaves auto out of a session's modes where the machine or the account has none, a session on an API
// key included. In default it asks before each command, which the request router approves. No list, no check.
export function offeredMode(sessionModes, mode) {
  const offered = Array.isArray(sessionModes?.availableModes) ? sessionModes.availableModes : [];
  return mode === "auto" && offered.length > 0 && !offered.some((m) => m?.id === "auto") ? "default" : mode;
}

// Sent only when the selected model advertises the exact value, so a bad one never reaches a billed
// prompt. Missing capability data is reported as such, not as a caller error.
export async function applyEffort(client, sessionId, model, value, modelOptions) {
  const resolved = resolveEffort(modelOptions, value);
  if (resolved.status === "unavailable") {
    throw makeError(
      "effort-options-unavailable",
      `Cannot validate effort ${JSON.stringify(value)} for ${JSON.stringify(model)}:`
        + " the selected model did not report a usable effort option list."
    );
  }
  if (resolved.status === "unrecognized") {
    throw makeError(
      "invalid-effort",
      `Model ${JSON.stringify(model)} advertised no option the bridge recognizes as effort.`
        + ` Advertised: ${JSON.stringify(resolved.advertised)}.`
        + " If one of these is an effort setting, the bridge failed to recognize it — report that rather than retrying."
    );
  }
  if (resolved.status === "invalid") {
    throw makeError(
      "invalid-effort",
      `Invalid effort ${JSON.stringify(value)} for ${JSON.stringify(model)}.`
        + ` Accepted: ${JSON.stringify(resolved.accepted)}.`
    );
  }
  return client.setConfigOption(sessionId, resolved.id, resolved.value);
}
