import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Plugin, Skill } from "@opencode/plugin";
import { resolvePluginOptions } from "./options";
import { AndroidPanelRpc } from "./rpc";
import { AndroidService, type AndroidPanelEventName } from "./core/android-service";
import type { DiagnosticEvent } from "./types";
import { registerAndroidTools } from "./tools/index";
import { AndroidPanelError, isAndroidPanelError } from "./util/errors";
import { shortHash } from "./util/hash";

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function optString(rec: Record<string, unknown>, key: string): string | undefined {
  const value = rec[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function requireString(rec: Record<string, unknown>, key: string): string {
  const value = optString(rec, key);
  if (!value) throw new AndroidPanelError("INVALID_ARGUMENT", `${key} is required`);
  return value;
}

function optNumber(rec: Record<string, unknown>, key: string): number | undefined {
  const value = rec[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function requireNumber(rec: Record<string, unknown>, key: string): number {
  const value = optNumber(rec, key);
  if (value === undefined) {
    throw new AndroidPanelError("INVALID_ARGUMENT", `${key} must be a finite number`);
  }
  return value;
}

function optBool(rec: Record<string, unknown>, key: string): boolean | undefined {
  const value = rec[key];
  return typeof value === "boolean" ? value : undefined;
}

function requireBool(rec: Record<string, unknown>, key: string): boolean {
  const value = optBool(rec, key);
  if (value === undefined) {
    throw new AndroidPanelError("INVALID_ARGUMENT", `${key} must be a boolean`);
  }
  return value;
}

function optStringArray(rec: Record<string, unknown>, key: string): string[] | undefined {
  const value = rec[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function optArray(rec: Record<string, unknown>, key: string): unknown[] | undefined {
  const value = rec[key];
  return Array.isArray(value) ? value : undefined;
}

function rpcError(
  context: { error: (...args: any[]) => any },
  err: unknown,
): unknown {
  if (isAndroidPanelError(err)) {
    return context.error("android_error", err.message, err.toJSON());
  }
  throw err;
}

/** Diagnostic lines written to the host log per window before the rest is held back. */
const LOG_BURST = 20;
const LOG_WINDOW_MS = 10_000;

/**
 * Writes diagnostic events to the host's logger, when this OpenCode version
 * hands plugins one (`ctx.logger`). Each line carries the event's structured
 * code. Past `LOG_BURST` lines per window the rest is counted, not written.
 */
function diagnosticsLogger(ctx: unknown): ((event: DiagnosticEvent) => void) | undefined {
  const logger = (ctx as { logger?: unknown } | null)?.logger;
  if (!logger || typeof logger !== "object") return undefined;
  const methods = logger as Record<string, unknown>;
  const write = (level: "info" | "warn", message: string, data: Record<string, unknown>): void => {
    const method = [methods[level], methods.info, methods.log].find((fn) => typeof fn === "function");
    if (typeof method !== "function") return;
    try {
      method.call(logger, message, data);
    } catch {
      // Logging must never break the plugin.
    }
  };
  let windowStart = 0;
  let written = 0;
  let heldBack = 0;
  return (event) => {
    const now = Date.now();
    if (now - windowStart >= LOG_WINDOW_MS) {
      if (heldBack > 0) write("info", "android-panel diagnostics held back", { count: heldBack });
      windowStart = now;
      written = 0;
      heldBack = 0;
    }
    if (written >= LOG_BURST) {
      heldBack += 1;
      return;
    }
    written += 1;
    const { seq: _seq, at: _at, count: _count, kind, ...data } = event;
    const failure = kind.endsWith(".error") || kind === "bridge.expire" || kind === "bridge.gone";
    write(
      failure ? "warn" : "info",
      `android-panel ${kind}${event.code ? ` ${event.code}` : ""}`,
      { kind, ...data },
    );
  };
}

export default Plugin.define({
  id: "opencode-android-panel",
  async setup(ctx) {
    const skillPath = fileURLToPath(
      new URL("../skills/android-panel/SKILL.md", import.meta.url),
    );
    let skillContent: string | null = null;
    try {
      skillContent = await readFile(skillPath, "utf8");
    } catch {
      // A missing or unreadable skill file must not keep the panel from loading;
      // the tools and RPC still work without the skill.
      skillContent = null;
    }
    const options = resolvePluginOptions(ctx.options);
    const workspaceDir =
      typeof ctx.location?.directory === "string" && ctx.location.directory.length > 0
        ? ctx.location.directory
        : process.cwd();

    let emitRpcEvent: ((name: AndroidPanelEventName, data: Record<string, unknown>) => void) | null =
      null;

    const logDiagnostic = diagnosticsLogger(ctx);
    const service = new AndroidService({
      options,
      workspaceDir,
      emitEvent: (name, data) => {
        emitRpcEvent?.(name, data);
      },
      ...(logDiagnostic ? { onDiagnostic: logDiagnostic } : {}),
    });

    /** Answers a failed RPC call, noting the failure and its code in the diagnostics. */
    const fail = (
      method: string,
      input: unknown,
      context: { error: (...args: any[]) => any },
      err: unknown,
    ): unknown => {
      // A refused bridge is already recorded by the registry, with its reason.
      if (!(isAndroidPanelError(err) && err.code === "BRIDGE_UNAUTHORIZED")) {
        const sessionID = optString(asRecord(input), "sessionID");
        service.recordError("rpc.error", err, { method, ...(sessionID ? { sessionID } : {}) });
      }
      return rpcError(context, err);
    };

    // Disposers of what setup registered so far; run in reverse order on teardown
    // and when setup fails part-way.
    const registrations: Array<() => Promise<void> | void> = [];
    const disposeAll = async (): Promise<void> => {
      emitRpcEvent = null;
      try {
        // Fail queued and running device operations fast instead of letting them
        // run against a plugin that is going away.
        service.operationQueue.cancelAll("Android panel is shutting down");
      } catch {
        // Ignore.
      }
      while (registrations.length > 0) {
        const dispose = registrations.pop()!;
        try {
          await dispose();
        } catch {
          // Cleanup continues even if one registration fails to dispose.
        }
      }
      try {
        await service.dispose();
      } catch {
        // Ignore.
      }
    };

    try {
      const toolsReg = await registerAndroidTools(ctx, service);
      registrations.push(() => toolsReg.dispose());

      const rpcReg = await ctx.rpc.register(AndroidPanelRpc, {
        state: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            return await service.getSessionState(sessionID);
          } catch (err) {
            return fail("state", input, context, err);
          }
        },

        devices: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = optString(rec, "sessionID") ?? "";
            const refresh = optBool(rec, "refresh") === true;
            return await service.listDevices(sessionID, refresh);
          } catch (err) {
            return fail("devices", input, context, err);
          }
        },

        attach: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const deviceId = optString(rec, "deviceId");
            const serial = optString(rec, "serial");
            const avdName = optString(rec, "avdName");
            const boot = optBool(rec, "boot");
            return await service.attach(
              sessionID,
              {
                ...(deviceId ? { deviceId } : {}),
                ...(serial ? { serial } : {}),
                ...(avdName ? { avdName } : {}),
                ...(boot !== undefined ? { boot } : {}),
              },
              "human",
              context.signal,
            );
          } catch (err) {
            return fail("attach", input, context, err);
          }
        },

        detach: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            return await service.detach(sessionID);
          } catch (err) {
            return fail("detach", input, context, err);
          }
        },

        setAgentAccess: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const enabled = requireBool(rec, "enabled");
            return await service.setAgentAccess(sessionID, enabled);
          } catch (err) {
            return fail("setAgentAccess", input, context, err);
          }
        },

        viewerOpen: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const viewerId = requireString(rec, "viewerId");
            const preferLocalWs = optBool(rec, "preferLocalWs") === true;
            return await service.viewerOpen(sessionID, viewerId, preferLocalWs);
          } catch (err) {
            return fail("viewerOpen", input, context, err);
          }
        },

        viewerHeartbeat: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const viewerId = requireString(rec, "viewerId");
            return await service.viewerHeartbeat(sessionID, viewerId);
          } catch (err) {
            return fail("viewerHeartbeat", input, context, err);
          }
        },

        viewerClose: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const viewerId = requireString(rec, "viewerId");
            return await service.viewerClose(sessionID, viewerId);
          } catch (err) {
            return fail("viewerClose", input, context, err);
          }
        },

        getFrame: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const viewerId = optString(rec, "viewerId");
            const cursor = optNumber(rec, "cursor");
            const waitMs = optNumber(rec, "waitMs");
            return await service.pollFrame(sessionID, {
              ...(viewerId ? { viewerId } : {}),
              ...(cursor !== undefined ? { cursor } : {}),
              ...(waitMs !== undefined ? { waitMs } : {}),
              signal: context.signal,
            });
          } catch (err) {
            return fail("getFrame", input, context, err);
          }
        },

        action: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const kind = requireString(rec, "kind");
            return await service.performAction(
              sessionID,
              "human",
              { ...rec, kind },
              context.signal,
            );
          } catch (err) {
            return fail("action", input, context, err);
          }
        },

        screenshot: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const recordFilmstrip = optBool(rec, "recordFilmstrip");
            const label = optString(rec, "label");
            const format = optString(rec, "format");
            if (format !== undefined && format !== "png" && format !== "jpeg") {
              throw new AndroidPanelError("INVALID_ARGUMENT", "format must be png or jpeg");
            }
            const maxWidth = optNumber(rec, "maxWidth");
            const shot = await service.takeScreenshot(sessionID, "human", {
              ...(recordFilmstrip !== undefined ? { recordFilmstrip } : {}),
              ...(label ? { label } : {}),
              ...(format ? { format } : {}),
              ...(maxWidth !== undefined ? { maxWidth } : {}),
              signal: context.signal,
            });
            const state = await service.getSessionState(sessionID);
            const display = state.device?.metadata?.display;
            const capturedAt = Date.now();
            // A single base64 copy of the image, inside `frame` (screenshots run to MBs).
            const frame = {
              seq: 0,
              etag: shortHash(shot.base64),
              mime: shot.mime,
              dataBase64: shot.base64,
              width: shot.width,
              height: shot.height,
              deviceWidth: display?.width ?? shot.sourceWidth,
              deviceHeight: display?.height ?? shot.sourceHeight,
              rotation: display?.rotation ?? 0,
              capturedAt,
              backend: "screencap-png",
            };
            return {
              frame,
              width: shot.width,
              height: shot.height,
              deviceName: shot.deviceName,
              serial: shot.serial,
              ...(shot.foreground ? { foreground: shot.foreground } : {}),
              ...(shot.note ? { note: shot.note } : {}),
              filmstripCount: state.filmstripCount,
            };
          } catch (err) {
            return fail("screenshot", input, context, err);
          }
        },

        formFactor: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const preset = optString(rec, "preset");
            const width = optNumber(rec, "width");
            const height = optNumber(rec, "height");
            const density = optNumber(rec, "density");
            return await service.applyFormFactor(
              sessionID,
              "human",
              {
                ...(preset ? { preset } : {}),
                ...(width !== undefined ? { width } : {}),
                ...(height !== undefined ? { height } : {}),
                ...(density !== undefined ? { density } : {}),
              },
              context.signal,
            );
          } catch (err) {
            return fail("formFactor", input, context, err);
          }
        },

        filmstrip: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const action = optString(rec, "action");
            const entryId = optString(rec, "entryId");
            const includeData = optBool(rec, "includeData");
            const label = optString(rec, "label");
            return await service.filmstripAction(sessionID, {
              ...(action ? { action: action as "list" | "get" | "clear" | "capture" } : {}),
              ...(entryId ? { entryId } : {}),
              ...(includeData !== undefined ? { includeData } : {}),
              ...(label ? { label } : {}),
              // Captures requested over RPC come from the panel user.
              actor: "human",
            });
          } catch (err) {
            return fail("filmstrip", input, context, err);
          }
        },

        avd: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const action = requireString(rec, "action");
            return await service.avdAction(
              sessionID,
              "human",
              { ...rec, action },
              context.signal,
            );
          } catch (err) {
            return fail("avd", input, context, err);
          }
        },

        wireless: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const action = requireString(rec, "action");
            return await service.wirelessAction(
              sessionID,
              "human",
              { ...rec, action },
              context.signal,
            );
          } catch (err) {
            return fail("wireless", input, context, err);
          }
        },

        apk: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const action = requireString(rec, "action");
            return await service.apkAction(
              sessionID,
              "human",
              { ...rec, action },
              context.signal,
            );
          } catch (err) {
            return fail("apk", input, context, err);
          }
        },

        logcat: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            return await service.logcatAction(sessionID, "human", rec, context.signal);
          } catch (err) {
            return fail("logcat", input, context, err);
          }
        },

        setSettings: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const width = optNumber(rec, "width");
            const jpegQuality = optNumber(rec, "jpegQuality");
            const maxFps = optNumber(rec, "maxFps");
            const mode = optString(rec, "mode");
            return await service.updateStreamSettings(sessionID, {
              ...(width !== undefined ? { width } : {}),
              ...(jpegQuality !== undefined ? { jpegQuality } : {}),
              ...(maxFps !== undefined ? { maxFps } : {}),
              ...(mode === "auto" || mode === "mjpeg" || mode === "screencap"
                ? { mode }
                : {}),
            });
          } catch (err) {
            return fail("setSettings", input, context, err);
          }
        },

        bridgeRegister: async (input, context) => {
          try {
            const rec = asRecord(input);
            const bridgeId = requireString(rec, "bridgeId");
            const platform = optString(rec, "platform") ?? "unknown";
            const sessionIDs = optStringArray(rec, "sessionIDs");
            const tools = rec.tools && typeof rec.tools === "object" && !Array.isArray(rec.tools)
              ? (rec.tools as Record<string, unknown>)
              : undefined;
            const devices = optArray(rec, "devices");
            const avds = optArray(rec, "avds");
            const capabilities = optStringArray(rec, "capabilities");
            const bridgeToken = optString(rec, "bridgeToken");
            return service.bridgeRegister({
              bridgeId,
              platform,
              ...(bridgeToken ? { bridgeToken } : {}),
              ...(sessionIDs ? { sessionIDs } : {}),
              ...(tools ? { tools } : {}),
              ...(devices ? { devices } : {}),
              ...(avds ? { avds } : {}),
              ...(capabilities ? { capabilities } : {}),
            });
          } catch (err) {
            return fail("bridgeRegister", input, context, err);
          }
        },

        bridgeHeartbeat: async (input, context) => {
          try {
            const rec = asRecord(input);
            const bridgeId = requireString(rec, "bridgeId");
            const bridgeToken = requireString(rec, "bridgeToken");
            const sessionIDs = optStringArray(rec, "sessionIDs");
            const devices = optArray(rec, "devices");
            const avds = optArray(rec, "avds");
            return service.bridgeHeartbeat({
              bridgeId,
              bridgeToken,
              ...(sessionIDs ? { sessionIDs } : {}),
              ...(devices ? { devices } : {}),
              ...(avds ? { avds } : {}),
            });
          } catch (err) {
            return fail("bridgeHeartbeat", input, context, err);
          }
        },

        bridgeUnregister: async (input, context) => {
          try {
            const rec = asRecord(input);
            const bridgeId = requireString(rec, "bridgeId");
            const bridgeToken = requireString(rec, "bridgeToken");
            const keepLeases = optBool(rec, "keepLeases") === true;
            return service.bridgeUnregister({ bridgeId, bridgeToken, keepLeases });
          } catch (err) {
            return fail("bridgeUnregister", input, context, err);
          }
        },

        bridgeCommandPoll: async (input, context) => {
          try {
            const rec = asRecord(input);
            const bridgeId = requireString(rec, "bridgeId");
            const bridgeToken = requireString(rec, "bridgeToken");
            const waitMs = optNumber(rec, "waitMs");
            return await service.bridgeCommandPoll(
              {
                bridgeId,
                bridgeToken,
                ...(waitMs !== undefined ? { waitMs } : {}),
              },
              context.signal,
            );
          } catch (err) {
            return fail("bridgeCommandPoll", input, context, err);
          }
        },

        bridgeCommandResult: async (input, context) => {
          try {
            const rec = asRecord(input);
            const bridgeId = requireString(rec, "bridgeId");
            const bridgeToken = requireString(rec, "bridgeToken");
            const commandId = requireString(rec, "commandId");
            const ok = requireBool(rec, "ok");
            const errorRec =
              rec.error && typeof rec.error === "object" && !Array.isArray(rec.error)
                ? (rec.error as Record<string, unknown>)
                : undefined;
            return service.bridgeCommandResult({
              bridgeId,
              bridgeToken,
              commandId,
              ok,
              ...(rec.result !== undefined ? { result: rec.result } : {}),
              ...(errorRec
                ? {
                    error: {
                      ...(typeof errorRec.code === "string" ? { code: errorRec.code } : {}),
                      ...(typeof errorRec.message === "string"
                        ? { message: errorRec.message }
                        : {}),
                      ...(typeof errorRec.mayHaveExecuted === "boolean"
                        ? { mayHaveExecuted: errorRec.mayHaveExecuted }
                        : {}),
                    },
                  }
                : {}),
            });
          } catch (err) {
            return fail("bridgeCommandResult", input, context, err);
          }
        },

        bridgeBlobGet: async (input, context) => {
          try {
            const rec = asRecord(input);
            const bridgeId = requireString(rec, "bridgeId");
            const bridgeToken = requireString(rec, "bridgeToken");
            const blobId = requireString(rec, "blobId");
            const offset = requireNumber(rec, "offset");
            const length = requireNumber(rec, "length");
            return await service.bridgeBlobGet({
              bridgeId,
              bridgeToken,
              blobId,
              offset,
              length,
            });
          } catch (err) {
            return fail("bridgeBlobGet", input, context, err);
          }
        },

        bridgeEvent: async (input, context) => {
          try {
            const rec = asRecord(input);
            const bridgeId = requireString(rec, "bridgeId");
            const bridgeToken = requireString(rec, "bridgeToken");
            const kind = requireString(rec, "kind");
            return service.bridgeEvent({ ...rec, bridgeId, bridgeToken, kind });
          } catch (err) {
            return fail("bridgeEvent", input, context, err);
          }
        },

        diagnostics: async (input, context) => {
          try {
            return service.getDiagnostics(optNumber(asRecord(input), "sinceSeq"));
          } catch (err) {
            return fail("diagnostics", input, context, err);
          }
        },
      });
      registrations.push(() => rpcReg.dispose());

      emitRpcEvent = (name, data) => {
        try {
          let pending: Promise<void>;
          switch (name) {
            case "changed":
              pending = rpcReg.events.emit("changed", data);
              break;
            case "activity":
              pending = rpcReg.events.emit("activity", data);
              break;
            case "touch":
              pending = rpcReg.events.emit("touch", data);
              break;
            case "crash":
              pending = rpcReg.events.emit("crash", data);
              break;
            case "filmstrip":
              pending = rpcReg.events.emit("filmstrip", data);
              break;
            default:
              return;
          }
          void pending.catch(() => {});
        } catch {
          // Event emission must never break the plugin.
        }
      };

      if (skillContent !== null) {
        const content = skillContent;
        const skillReg = await ctx.skill.transform((editor) => {
          editor.add(
            Skill.Info.make({
              id: Skill.ID.make("android-panel"),
              name: Skill.Name.make("android-panel"),
              description:
                "Develop, run, verify, and debug Android apps with the opencode-android-panel live device and emulator tools. Use when building or testing an Android app, inspecting the UI hierarchy, tapping or typing, capturing screenshots or filmstrips, testing responsive form factors, or diagnosing crashes and logcat on a connected emulator or physical device.",
              autoinvoke: true,
              path: Skill.Info.fields.path.make(skillPath),
              content,
            }),
          );
        });
        registrations.push(() => skillReg.dispose());
      }

      const eventAbort = new AbortController();
      const eventLoop = runSessionEventLoop(
        (signal) =>
          ctx.event.subscribe({
            // A moved session keeps its device; only deletion/archival releases it.
            types: ["session.deleted", "session.archived"],
            signal,
          }) as AsyncIterable<{ type: string; data?: unknown }>,
        (type, sessionID) => service.handleSessionEvent(type, sessionID),
        eventAbort.signal,
      );
      registrations.push(async () => {
        eventAbort.abort();
        await Promise.race([
          eventLoop.catch(() => {}),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 200);
            timer.unref?.();
          }),
        ]);
      });

      let cleaned = false;
      return async () => {
        if (cleaned) return;
        cleaned = true;
        await disposeAll();
      };
    } catch (err) {
      // Undo whatever setup registered before failing, newest first.
      await disposeAll();
      throw err;
    }
  },
});

const EVENT_RETRY_MIN_MS = 500;
const EVENT_RETRY_MAX_MS = 30_000;

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    timer.unref?.();
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Follows session lifecycle events, resubscribing with exponential backoff when
 * the event stream fails or ends, until `signal` aborts.
 */
async function runSessionEventLoop(
  subscribe: (signal: AbortSignal) => AsyncIterable<{ type: string; data?: unknown }>,
  onSessionGone: (type: string, sessionID: string) => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  let retryMs = EVENT_RETRY_MIN_MS;
  while (!signal.aborted) {
    try {
      for await (const event of subscribe(signal)) {
        retryMs = EVENT_RETRY_MIN_MS;
        if (event.type !== "session.deleted" && event.type !== "session.archived") continue;
        const data = event.data as { sessionID?: unknown } | undefined;
        const sessionID = data && typeof data.sessionID === "string" ? data.sessionID : "";
        if (!sessionID) continue;
        try {
          await onSessionGone(event.type, sessionID);
        } catch {
          // One failed cleanup must not stop the loop.
        }
      }
    } catch {
      // Transient stream failure: resubscribe below.
    }
    if (signal.aborted) return;
    await abortableDelay(retryMs, signal);
    retryMs = Math.min(EVENT_RETRY_MAX_MS, retryMs * 2);
  }
}
