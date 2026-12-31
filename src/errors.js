/**
 * Every failure carries a `reason`, so a caller can tell "fix your arguments" from "retry" without
 * parsing prose. Errors off the wire also carry the agent's JSON-RPC `code`. A note goes on a new
 * error with the old one as its `cause`: a caught error may be frozen or a primitive.
 *
 * details is what the run had reached, which the server returns beside the message.
 *
 * @typedef {Error & { reason?: string, code?: number, method?: string, details?: Record<string, any> }} DelegateError
 */

/**
 * @param {string | undefined} reason
 * @param {string} message
 * @param {{ code?: number, method?: string, cause?: unknown, details?: Record<string, any> }} [extra]
 * @returns {Readonly<DelegateError>}
 */
export function makeError(reason, message, { code, method, cause, details } = {}) {
  /** @type {DelegateError} */
  const err = new Error(message, cause === undefined ? undefined : { cause });
  if (reason !== undefined) err.reason = reason;
  if (code !== undefined) err.code = code;
  if (method !== undefined) err.method = method;
  if (details !== undefined) err.details = details;
  return err;
}

// The request and code of an error agy answered with, as " (session/new JSON-RPC -32603)"; else "".
export function rpcNote(err) {
  if (err?.reason || typeof err?.code !== "number") return "";
  return ` (${err.method ? `${err.method} ` : ""}JSON-RPC ${err.code})`;
}
