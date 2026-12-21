// Typed wrapper over Server.RpcAsync("android-panel", method, input, opts).

"use strict";

const RPC_ID = "android-panel";

/** The host accepts request timeouts in whole seconds, within this range. */
const TIMEOUT_MIN_SECONDS = 1;
const TIMEOUT_MAX_SECONDS = 300;
/** Reads the panel refreshes all the time: a server that has not answered by now is stuck. */
const QUICK_TIMEOUT_MS = 15000;
/** Attaching can boot an emulator and an install pushes a whole APK. */
const LONG_TIMEOUT_MS = 300000;

/**
 * @typedef {Error & {
 *   name: "RpcError",
 *   code: string,
 *   status: number,
 *   mayHaveExecuted: boolean,
 *   details?: Record<string, any>,
 * }} RpcError
 */

/**
 * Request options: the host's own, plus `timeoutMs` in milliseconds. The host's
 * `timeout` is in seconds.
 * @typedef {ServerRequestOptions & { timeoutMs?: number }} RpcCallOptions
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {string} message
 * @param {string} code
 * @param {number} status
 * @param {boolean} mayHaveExecuted
 * @param {Record<string, any> | undefined} details
 * @returns {RpcError}
 */
function makeRpcError(message, code, status, mayHaveExecuted, details) {
  const err = /** @type {RpcError} */ (new Error(message || "RPC failed"));
  err.name = "RpcError";
  err.code = code || "COMMAND_FAILED";
  err.status = Number.isFinite(status) ? status : 0;
  err.mayHaveExecuted = mayHaveExecuted === true;
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isRpcError(err) {
  return !!err && typeof err === "object" && /** @type {any} */ (err).name === "RpcError";
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorMessage(err) {
  if (err instanceof Error && typeof err.message === "string" && err.message.trim() !== "") {
    return err.message;
  }
  if (typeof err === "string" && err.trim() !== "") {
    return err;
  }
  if (isRecord(err)) {
    if (typeof err.message === "string" && err.message.trim() !== "") {
      return err.message;
    }
    if (typeof err.error === "string" && err.error.trim() !== "") {
      return err.error;
    }
    if (isRecord(err.error) && typeof err.error.message === "string" && err.error.message.trim() !== "") {
      return err.error.message;
    }
  }
  return "Unknown error";
}

/**
 * Extracts the normalized error code from flat RPC errors, OpenCode handler
 * errors (`{ type, message, data: { code, ... } }`) and nested wrappers.
 * @param {unknown} err
 * @param {number} [depth]
 * @returns {string}
 */
function errorCode(err, depth) {
  const level = depth || 0;
  if (level > 4 || !isRecord(err)) return "COMMAND_FAILED";
  if (typeof err.code === "string" && err.code.trim() !== "") {
    return err.code;
  }
  for (const key of ["error", "data", "details", "android_error"]) {
    if (isRecord(err[key])) {
      const nested = errorCode(err[key], level + 1);
      if (nested !== "COMMAND_FAILED") return nested;
    }
  }
  return "COMMAND_FAILED";
}

/**
 * @param {unknown} err
 * @param {number} [depth]
 * @returns {boolean}
 */
function mayHaveExecuted(err, depth) {
  const level = depth || 0;
  if (level > 4 || !isRecord(err)) return false;
  if (err.mayHaveExecuted === true) return true;
  for (const key of ["error", "data", "details", "android_error"]) {
    if (isRecord(err[key]) && mayHaveExecuted(err[key], level + 1)) return true;
  }
  return false;
}

/**
 * @param {unknown} err
 * @returns {Record<string, any> | undefined}
 */
function errorDetails(err) {
  if (!isRecord(err)) return undefined;
  if (isRecord(err.details)) return err.details;
  if (isRecord(err.data) && isRecord(err.data.details)) return err.data.details;
  if (isRecord(err.data)) return err.data;
  if (isRecord(err.error)) return errorDetails(err.error);
  return undefined;
}

/**
 * Builds a readable message from a response whose body was not a JSON error:
 * the HTTP status plus the start of the body text (HTML tags dropped).
 * @param {any} res
 * @param {number} status
 * @returns {string}
 */
function httpFallbackMessage(res, status) {
  const raw = res && typeof res.text === "string" ? res.text : "";
  const snippet = raw
    .slice(0, 2000)
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  const transport = res && typeof res.error === "string" ? res.error.trim() : "";
  const head = status > 0 ? `HTTP ${status}` : transport || "RPC failed";
  if (snippet) return `${head}: ${snippet}`;
  if (status > 0 && transport) return `${head}: ${transport}`;
  return head;
}

/**
 * @param {any} json
 * @param {any} res
 * @returns {RpcError}
 */
function extractRpcError(json, res) {
  const status = res && typeof res.status === "number" ? res.status : 0;
  /** @type {Record<string, any> | null} */
  let source = null;
  if (isRecord(json)) {
    if (isRecord(json.error)) {
      source = json.error;
    } else if (isRecord(json.android_error)) {
      source = json.android_error;
    } else {
      source = json;
    }
  }
  const sourceCode = source ? errorCode(source) : "COMMAND_FAILED";
  const fallbackCode =
    isRecord(json) && isRecord(json.details) && typeof json.details.code === "string"
      ? json.details.code
      : status === 404
        ? "NOT_FOUND"
        : status === 403
          ? "FORBIDDEN"
          : status === 401
            ? "UNAUTHORIZED"
            : "COMMAND_FAILED";
  const code = sourceCode !== "COMMAND_FAILED" ? sourceCode : fallbackCode;
  const exec = source ? mayHaveExecuted(source) : false;
  const details = source ? errorDetails(source) : undefined;
  let message = errorMessage(source || json);
  if (message === "Unknown error") {
    // The body was not a JSON error (an HTML proxy page, plain text or nothing):
    // report the HTTP status and the start of the body instead.
    message = httpFallbackMessage(res, status);
  }
  return makeRpcError(message, code, status, exec, details);
}

/**
 * Parses an RPC response body, unwrapping `{ output }` / `{ data: { output } }`
 * and throwing a normalized RpcError on failure.
 * @param {ServerResponse | any} res
 * @returns {any}
 */
function unwrapRpcResponse(res) {
  if (!isRecord(res)) {
    throw makeRpcError("RPC failed", "COMMAND_FAILED", 0, false, undefined);
  }
  let json = res.json;
  if (json === undefined && typeof res.text === "string" && res.text.trim() !== "") {
    try {
      json = JSON.parse(res.text);
    } catch {
      json = undefined;
    }
  }
  if (res.ok !== true) {
    throw extractRpcError(json, res);
  }
  if (isRecord(json)) {
    const hasOutput = Object.prototype.hasOwnProperty.call(json, "output");
    const hasDataOutput =
      isRecord(json.data) && Object.prototype.hasOwnProperty.call(json.data, "output");
    if (hasOutput) {
      return json.output;
    }
    if (hasDataOutput) {
      return json.data.output;
    }
    // `error: null` (or `android_error: null`) is a success body, not a failure.
    if (
      json.ok === false ||
      json.android_error != null ||
      (json.error != null && json.ok !== true && json.sessionID === undefined)
    ) {
      throw extractRpcError(json, res);
    }
    return json;
  }
  if (json !== undefined) {
    return json;
  }
  return typeof res.text === "string" ? res.text : undefined;
}

/**
 * Checks whether the window's active server runs on this machine.
 * @param {ServerService | any} Server
 * @param {ServersService | any} [Servers]
 * @returns {boolean}
 */
function isLocalServer(Server, Servers) {
  try {
    if (Server && typeof Server.IsLocal === "function" && Server.IsLocal() === true) {
      return true;
    }
  } catch {
    // Fall through to the endpoint check.
  }
  try {
    if (Servers && typeof Servers.Endpoint === "function") {
      const endpoint = Servers.Endpoint();
      if (endpoint && endpoint.sameMachine === true) {
        return true;
      }
    }
  } catch {
    // Not available.
  }
  return false;
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isPositive(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * The timeout a method gets when its caller names none, in milliseconds, or 0 for
 * the host's default: 15 s for `state` and `devices`, 300 s for `attach` and for an
 * APK install.
 * @param {string} method
 * @param {Record<string, any> | undefined} input
 * @returns {number}
 */
function defaultTimeoutMs(method, input) {
  if (method === "state" || method === "devices") return QUICK_TIMEOUT_MS;
  if (method === "attach") return LONG_TIMEOUT_MS;
  if (method === "apk" && isRecord(input) && input.action === "install") return LONG_TIMEOUT_MS;
  return 0;
}

/**
 * Turns call options into the host's request options. An explicit `timeoutMs`
 * wins, then an explicit `timeout` (seconds), then the method's default. The host
 * takes whole seconds from 1 to 300, so milliseconds are rounded up into that range.
 * @param {string} method
 * @param {Record<string, any> | undefined} input
 * @param {RpcCallOptions | undefined} opts
 * @returns {ServerRequestOptions | undefined}
 */
function requestOptions(method, input, opts) {
  const given = isRecord(opts) ? /** @type {RpcCallOptions} */ (opts) : undefined;
  /** @type {ServerRequestOptions} */
  const out = {};
  if (given) {
    if (typeof given.server === "string") out.server = given.server;
    if (typeof given.directory === "string") out.directory = given.directory;
    if (isRecord(given.headers)) out.headers = given.headers;
  }
  let timeoutMs = 0;
  if (given && isPositive(given.timeoutMs)) timeoutMs = given.timeoutMs;
  else if (given && isPositive(given.timeout)) out.timeout = given.timeout;
  else timeoutMs = defaultTimeoutMs(method, input);
  if (timeoutMs > 0) {
    out.timeout = Math.min(TIMEOUT_MAX_SECONDS, Math.max(TIMEOUT_MIN_SECONDS, Math.ceil(timeoutMs / 1000)));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Calls one `android-panel` RPC method and returns its unwrapped output.
 * `opts.timeoutMs` bounds the request; without it `state`, `devices`, `attach` and
 * APK installs get a default (see `defaultTimeoutMs`).
 * @param {ServerService | any} Server
 * @param {string} method
 * @param {Record<string, any>} [input]
 * @param {RpcCallOptions} [opts]
 * @returns {Promise<any>}
 */
async function callRpc(Server, method, input, opts) {
  if (!Server || typeof Server.RpcAsync !== "function") {
    throw makeRpcError("Server RPC is unavailable", "COMMAND_FAILED", 0, false, undefined);
  }
  let res;
  try {
    res = await Server.RpcAsync(RPC_ID, method, input || {}, requestOptions(method, input, opts));
  } catch (err) {
    if (isRpcError(err)) {
      throw err;
    }
    const status =
      isRecord(err) && typeof err.status === "number" && Number.isFinite(err.status) ? err.status : 0;
    throw makeRpcError(
      errorMessage(err),
      errorCode(err),
      status,
      mayHaveExecuted(err),
      errorDetails(err),
    );
  }
  return unwrapRpcResponse(res);
}

/**
 * Creates a bound RPC caller plus a session-scoped helper. Both take
 * `{ timeoutMs }` (milliseconds) next to the host's request options.
 * @param {ServerService | any} Server
 * @returns {{
 *   call: (method: string, input?: Record<string, any>, opts?: RpcCallOptions) => Promise<any>,
 *   forSession: (sessionID: string, baseOptions?: RpcCallOptions) => (method: string, input?: Record<string, any>, opts?: RpcCallOptions) => Promise<any>,
 * }}
 */
function createRpc(Server) {
  /**
   * @param {string} method
   * @param {Record<string, any>} [input]
   * @param {RpcCallOptions} [opts]
   */
  function call(method, input, opts) {
    return callRpc(Server, method, input, opts);
  }
  /**
   * @param {string} sessionID
   * @param {RpcCallOptions} [baseOptions]
   */
  function forSession(sessionID, baseOptions) {
    /**
     * @param {string} method
     * @param {Record<string, any>} [input]
     * @param {RpcCallOptions} [opts]
     */
    return function sessionCall(method, input, opts) {
      /** @type {RpcCallOptions | undefined} */
      let mergedOptions;
      if (baseOptions || opts) {
        mergedOptions = { ...(baseOptions || {}), ...(opts || {}) };
        // A per-call timeout replaces the base timeout, whichever unit each one used.
        if (opts && (opts.timeoutMs !== undefined || opts.timeout !== undefined)) {
          if (opts.timeoutMs === undefined) delete mergedOptions.timeoutMs;
          if (opts.timeout === undefined) delete mergedOptions.timeout;
        }
      }
      return callRpc(
        Server,
        method,
        { sessionID, ...(input && typeof input === "object" ? input : {}) },
        mergedOptions,
      );
    };
  }
  return { call, forSession };
}

module.exports = {
  RPC_ID,
  callRpc,
  createRpc,
  errorCode,
  errorDetails,
  errorMessage,
  extractRpcError,
  isLocalServer,
  isRpcError,
  makeRpcError,
  mayHaveExecuted,
  unwrapRpcResponse,
};
