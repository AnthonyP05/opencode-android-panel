import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Plugin, Skill } from "@opencode/plugin";
import { resolvePluginOptions } from "./options";
import { AndroidPanelRpc } from "./rpc";
import { AndroidService, type AndroidPanelEventName } from "./core/android-service";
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

export default Plugin.define({
  id: "opencode-android-panel",
  async setup(ctx) {
    const skillPath = fileURLToPath(
      new URL("../skills/android-panel/SKILL.md", import.meta.url),
    );
    const skillContent = await readFile(skillPath, "utf8");
    const options = resolvePluginOptions(ctx.options);
    const workspaceDir =
      typeof ctx.location?.directory === "string" && ctx.location.directory.length > 0
        ? ctx.location.directory
        : process.cwd();

    let emitRpcEvent: ((name: AndroidPanelEventName, data: Record<string, unknown>) => void) | null =
      null;

    const service = new AndroidService({
      options,
      workspaceDir,
      emitEvent: (name, data) => {
        emitRpcEvent?.(name, data);
      },
    });

    try {
      const toolsReg = await registerAndroidTools(ctx, service);

      const rpcReg = await ctx.rpc.register(AndroidPanelRpc, {
        state: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            return await service.getSessionState(sessionID);
          } catch (err) {
            return rpcError(context, err);
          }
        },

        devices: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = optString(rec, "sessionID") ?? "";
            const refresh = optBool(rec, "refresh") === true;
            return await service.listDevices(sessionID, refresh);
          } catch (err) {
            return rpcError(context, err);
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
            return rpcError(context, err);
          }
        },

        detach: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            return await service.detach(sessionID);
          } catch (err) {
            return rpcError(context, err);
          }
        },

        setAgentAccess: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const enabled = requireBool(rec, "enabled");
            return await service.setAgentAccess(sessionID, enabled);
          } catch (err) {
            return rpcError(context, err);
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
            return rpcError(context, err);
          }
        },

        viewerHeartbeat: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const viewerId = requireString(rec, "viewerId");
            return await service.viewerHeartbeat(sessionID, viewerId);
          } catch (err) {
            return rpcError(context, err);
          }
        },

        viewerClose: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const viewerId = requireString(rec, "viewerId");
            return await service.viewerClose(sessionID, viewerId);
          } catch (err) {
            return rpcError(context, err);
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
            return rpcError(context, err);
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
            return rpcError(context, err);
          }
        },

        screenshot: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const recordFilmstrip = optBool(rec, "recordFilmstrip");
            const label = optString(rec, "label");
            const shot = await service.takeScreenshot(sessionID, "human", {
              ...(recordFilmstrip !== undefined ? { recordFilmstrip } : {}),
              ...(label ? { label } : {}),
              signal: context.signal,
            });
            const state = await service.getSessionState(sessionID);
            const display = state.device?.metadata?.display;
            const capturedAt = Date.now();
            const frame = {
              seq: 0,
              etag: shortHash(shot.base64),
              mime: "image/png",
              dataBase64: shot.base64,
              width: shot.width,
              height: shot.height,
              deviceWidth: display?.width ?? shot.width,
              deviceHeight: display?.height ?? shot.height,
              rotation: display?.rotation ?? 0,
              capturedAt,
              backend: "screencap-png",
            };
            return {
              frame,
              screenshot: frame,
              dataBase64: shot.base64,
              mime: "image/png",
              width: shot.width,
              height: shot.height,
              deviceName: shot.deviceName,
              serial: shot.serial,
              ...(shot.foreground ? { foreground: shot.foreground } : {}),
              filmstripCount: state.filmstripCount,
            };
          } catch (err) {
            return rpcError(context, err);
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
            return rpcError(context, err);
          }
        },

        filmstrip: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            const action = optString(rec, "action");
            const entryId = optString(rec, "entryId");
            const includeData = optBool(rec, "includeData");
            return await service.filmstripAction(sessionID, {
              ...(action ? { action: action as "list" | "get" | "clear" | "capture" } : {}),
              ...(entryId ? { entryId } : {}),
              ...(includeData !== undefined ? { includeData } : {}),
            });
          } catch (err) {
            return rpcError(context, err);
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
            return rpcError(context, err);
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
            return rpcError(context, err);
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
            return rpcError(context, err);
          }
        },

        logcat: async (input, context) => {
          try {
            const rec = asRecord(input);
            const sessionID = requireString(rec, "sessionID");
            return await service.logcatAction(sessionID, "human", rec, context.signal);
          } catch (err) {
            return rpcError(context, err);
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
            return rpcError(context, err);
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
            return service.bridgeRegister({
              bridgeId,
              platform,
              ...(sessionIDs ? { sessionIDs } : {}),
              ...(tools ? { tools } : {}),
              ...(devices ? { devices } : {}),
              ...(avds ? { avds } : {}),
            });
          } catch (err) {
            return rpcError(context, err);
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
            return rpcError(context, err);
          }
        },

        bridgeUnregister: async (input, context) => {
          try {
            const rec = asRecord(input);
            const bridgeId = requireString(rec, "bridgeId");
            const bridgeToken = requireString(rec, "bridgeToken");
            return service.bridgeUnregister({ bridgeId, bridgeToken });
          } catch (err) {
            return rpcError(context, err);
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
            return rpcError(context, err);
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
            return rpcError(context, err);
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
            return rpcError(context, err);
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
            return rpcError(context, err);
          }
        },
      });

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

      const skillReg = await ctx.skill.transform((editor) => {
        editor.add(
          Skill.Info.make({
            id: Skill.ID.make("android-panel"),
            name: Skill.Name.make("android-panel"),
            description:
              "Develop, run, verify, and debug Android apps with the opencode-android-panel live device and emulator tools. Use when building or testing an Android app, inspecting the UI hierarchy, tapping or typing, capturing screenshots or filmstrips, testing responsive form factors, or diagnosing crashes and logcat on a connected emulator or physical device.",
            autoinvoke: true,
            path: Skill.Info.fields.path.make(skillPath),
            content: skillContent,
          }),
        );
      });

      const eventAbort = new AbortController();
      const eventLoop = (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: ["session.deleted", "session.archived", "session.moved"],
            signal: eventAbort.signal,
          })) {
            if (
              event.type === "session.deleted" ||
              event.type === "session.archived" ||
              event.type === "session.moved"
            ) {
              const data = event.data as unknown as { sessionID?: unknown } | undefined;
              const sessionID =
                data && typeof data.sessionID === "string" ? data.sessionID : "";
              if (sessionID) {
                await service.handleSessionEvent(event.type, sessionID);
              }
            }
          }
        } catch {
          if (!eventAbort.signal.aborted) {
            // Ignore transient event stream failures; leases can still be detached manually.
          }
        }
      })();

      let cleaned = false;
      return async () => {
        if (cleaned) return;
        cleaned = true;
        eventAbort.abort();
        await Promise.race([
          eventLoop.catch(() => {}),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 200);
            timer.unref?.();
          }),
        ]);
        const disposers: Array<() => Promise<void> | void> = [
          () => toolsReg.dispose(),
          () => skillReg.dispose(),
          () => rpcReg.dispose(),
          () => service.dispose(),
        ];
        for (const dispose of disposers) {
          try {
            await dispose();
          } catch {
            // Cleanup continues even if one registration fails to dispose.
          }
        }
      };
    } catch (err) {
      try {
        await service.dispose();
      } catch {
        // Ignore cleanup failures while rethrowing setup errors.
      }
      throw err;
    }
  },
});
