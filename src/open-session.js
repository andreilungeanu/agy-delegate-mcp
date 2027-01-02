import { makeError, rpcNote } from "./errors.js";
import { DEFAULT_MODEL, allowedValues, assertKnownModel, configOptionValue, effortSettings, modelOption, optionsFrom, resolveEffort } from "./model-options.js";
import { recallSettings, recordSettings } from "./session-settings.js";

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
    // Signed out: nothing is wrong with the session.
    if (err?.code === -32000) throw err;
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
// key included. No list, no check.
function lacksAuto(sessionModes) {
  const offered = Array.isArray(sessionModes?.availableModes) ? sessionModes.availableModes : [];
  return offered.length > 0 && !offered.some((m) => m?.id === "auto");
}

// Sent only when the selected model advertises the exact value, so a bad one never reaches a billed
// prompt. Missing capability data is reported as such, not as a caller error.
async function applyEffort(client, sessionId, model, value, modelOptions) {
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

// Sets the opened session's model, effort and mode, and records the first two for a later resume.
// isSettled is asked, not passed as a value: a cancel can land while a step is awaited.
/** @param {any} client @param {{ sessionId: string, resumed: boolean, model?: string, effort?: string, mode: string, isSettled: () => boolean }} opts */
export async function configureSession(client, { sessionId, resumed, model, effort, mode, isSettled }) {
  /** @type {string | undefined} */
  let retiredModel;
  /** @type {string | undefined} */
  let retiredEffort;
  // The options in force, replaced by each config reply. A resumed session opens at agy's
  // defaults (agy #1460), so model, effort and mode are compared and re-sent every time.
  let options = client.configOptions;
  // Only a resume that took inherits: a fallback to a fresh session is a different session.
  let earlier = resumed ? await recallSettings(sessionId) : undefined;
  // None for a session this plugin never ran, or last ran past the time a record is kept.
  const noSettingsRecord = resumed && !earlier && model === undefined;
  // The default applies only where agy offers it: an account without it runs agy's own default.
  const offered = allowedValues(modelOption(options));
  // A record outlives the model it names: agy may have retired it since.
  if (model === undefined && earlier?.model !== undefined && offered.length > 0 && !offered.includes(earlier.model)) {
    retiredModel = earlier.model;
    earlier = undefined;
  }
  const defaultUnavailable = model === undefined && earlier?.model === undefined
    && offered.length > 0 && !offered.includes(DEFAULT_MODEL);
  const targetModel = model ?? earlier?.model ?? (defaultUnavailable ? configOptionValue(options, "model") : DEFAULT_MODEL);
  // A remembered effort holds only on the model it was set for: another model may not offer it.
  let targetEffort = effort ?? (targetModel === earlier?.model ? earlier?.effort : undefined);
  if (targetModel !== undefined) {
    assertKnownModel(options, targetModel);
    if (configOptionValue(options, "model") !== targetModel) {
      options = optionsFrom(await client.setConfigOption(sessionId, "model", targetModel));
    }
  }
  // Kept across the effort reply, which may carry only the option it changed.
  const modelBeforeEffort = configOptionValue(options, "model");
  // As with the model: only a level the caller names is worth failing over.
  if (effort === undefined && targetEffort !== undefined && resolveEffort(options, targetEffort).status !== "matched") {
    retiredEffort = targetEffort;
    targetEffort = undefined;
  }
  if (targetEffort !== undefined) {
    const target = targetModel ?? modelBeforeEffort ?? "the session's model";
    options = optionsFrom(await applyEffort(client, sessionId, target, targetEffort, options));
  }
  const servedModel = configOptionValue(options, "model") ?? modelBeforeEffort;
  // Saved once agy accepted them, and not by a setup that a cancel left running.
  if (!isSettled()) await recordSettings(sessionId, { model: targetModel ?? servedModel, effort: targetEffort });
  // What agy reported in force, never the requested value.
  const effectiveEffort = effortSettings(options);
  const noAuto = lacksAuto(client.sessionModes);
  await client.setMode(sessionId, noAuto && mode === "auto" ? "default" : mode);
  /** @type {string[]} */
  const warnings = [];
  // Outside auto agy asks before each command (measured, agy 1.6.7), which would stop the turn at every one.
  if (client.approvals === "auto" && (noAuto || mode !== "auto")) {
    client.approvals = "always";
    if (noAuto) warnings.push("agy offers no auto mode here, so its commands ran outside its sandbox and every action it asked permission for was approved.");
  }
  if (defaultUnavailable) {
    warnings.push(`${DEFAULT_MODEL}, the default model, is not offered on this account, so agy's default${servedModel ? ` (${servedModel})` : ""} ran. Pass model to choose one.`);
  }
  if (retiredModel) {
    warnings.push(`agy no longer offers ${retiredModel}, the model set earlier on this session, so it ran${servedModel ? ` ${servedModel}` : " the default model"}. Pass model to choose one.`);
  }
  if (retiredEffort) {
    warnings.push(`${servedModel ?? "The model"} no longer offers ${retiredEffort}, the effort set earlier on this session, so it ran at agy's level for the model. Pass effort to choose one.`);
  }
  if (noSettingsRecord) {
    warnings.push(`There is no record of the model set earlier on this session, so it ran the default model${servedModel ? ` (${servedModel})` : ""}. Pass model to choose one.`);
  }
  return { servedModel, effectiveEffort, warnings };
}
