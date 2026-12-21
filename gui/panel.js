// OpenCode-native side panel for the Android Panel plugin.

"use strict";

const ui = require("@opencode/ui");
const { errorMessage } = require("./rpc");
const {
  buildTouchTrailShapes,
  classifyPointerGesture,
  computeBezelLayout,
  mapSurfaceKeyEvent,
  scrollEventToSwipe,
  surfacePointToDevice,
} = require("./shared/geometry");
const { FORM_FACTOR_PRESETS, formatAge, formatSize } = require("./state");

/**
 * @typedef {"status-danger" | "status-warning" | "text-base" | "text-muted"} LogLevelColor
 * @typedef {{ text: string, variant: "neutral" | "accent" | "subtle" | "warning" | "danger" | "success" }} DeviceBadge
 * @typedef {"" | "off" | "locked" | "lockedSecure"} ScreenCondition
 */

/** Log rows drawn at most; older matches stay in the copy and send actions. */
const LOG_DISPLAY_LIMIT = 300;
/** Width of one filmstrip card plus its gap. */
const FILMSTRIP_CARD_STRIDE = 136;

/**
 * Whether a device is attached and online (`adb` state `device`).
 * @param {any} entry
 * @returns {boolean}
 */
function deviceReady(entry) {
  return !!(entry && entry.attached && entry.device && entry.device.state === "device");
}

/**
 * Whether the person at the panel may send input right now.
 * @param {any} entry
 * @returns {boolean}
 */
function canInteract(entry) {
  return deviceReady(entry) && !entry.busy && !entry.booting;
}

/**
 * Tells why device actions are unavailable.
 * @param {any} env
 * @param {any} entry
 */
function toastNotReady(env, entry) {
  const I18n = env.I18n;
  if (!entry.attached || !entry.device) {
    env.Toast.Info(I18n.T("toast.noDevice"));
  } else if (entry.device.state === "unauthorized") {
    env.Toast.Info(I18n.T("screen.unauthorized"));
  } else {
    env.Toast.Info(I18n.T("screen.offline"));
  }
}

/**
 * Reads the display condition from device metadata.
 * @param {any} device
 * @returns {ScreenCondition}
 */
function screenCondition(device) {
  const meta = device && device.metadata;
  if (!meta || typeof meta !== "object") return "";
  if (meta.screenOn === false || meta.screenState === "off" || meta.screenState === "doze") return "off";
  if (meta.screenLocked === true) return meta.lockSecure === true ? "lockedSecure" : "locked";
  return "";
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {string} anchorKey
 */
function openDevicePicker(env, entry, anchorKey) {
  if (env.localAdb) void env.localAdb.refresh(false);
  void env.state.refreshDevices(entry.sessionId, false);
  env.Popover.Toggle({
    id: "device-picker",
    anchorKey,
    triggerKey: anchorKey,
    side: "bottom",
    align: "start",
    gap: 6,
    data: { sessionId: entry.sessionId },
  });
}

/**
 * @param {any} env
 * @param {any} entry
 */
function openWirelessDialog(env, entry) {
  if (env.dialogUi && typeof env.dialogUi.resetWireless === "function") {
    env.dialogUi.resetWireless();
  }
  env.Dialog.Open("wireless-adb", { sessionId: entry.sessionId });
}

/**
 * @param {any} env
 * @param {any} entry
 */
function openCustomFormFactorDialog(env, entry) {
  const disp = entry.device && entry.device.metadata && entry.device.metadata.display;
  if (disp) {
    const width = disp.overrideWidth || disp.physicalWidth || disp.width || 1080;
    const height = disp.overrideHeight || disp.physicalHeight || disp.height || 2400;
    env.editors.customWidth.SetText(String(width));
    env.editors.customHeight.SetText(String(height));
    env.editors.customDensity.SetText(String(disp.density || 420));
  } else {
    const size = env.state.displaySize(entry);
    env.editors.customWidth.SetText(String(size.width));
    env.editors.customHeight.SetText(String(size.height));
    env.editors.customDensity.SetText("420");
  }
  if (env.dialogUi && typeof env.dialogUi.resetCustomFormFactor === "function") {
    env.dialogUi.resetCustomFormFactor();
  }
  env.Dialog.Open("custom-form-factor", { sessionId: entry.sessionId });
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {string} avdName
 */
function openSnapshotsDialog(env, entry, avdName) {
  if (env.dialogUi && typeof env.dialogUi.openSnapshots === "function") {
    env.dialogUi.openSnapshots(entry.sessionId, avdName);
  }
  env.Dialog.Open("snapshots", { sessionId: entry.sessionId, avdName });
}

/**
 * @param {any} env
 * @param {any} device
 * @returns {DeviceBadge | null}
 */
function badgeForDevice(env, device) {
  if (!device) return null;
  if (device.kind === "emulator") {
    return { text: env.I18n.T("panel.badge.emulator"), variant: "accent" };
  }
  if (device.connection === "network" || device.connection === "mdns") {
    return { text: env.I18n.T("panel.badge.wifi"), variant: "subtle" };
  }
  if (device.source === "desktop") {
    return { text: env.I18n.T("panel.badge.local"), variant: "success" };
  }
  if (device.connection === "usb") {
    return { text: env.I18n.T("panel.badge.usb"), variant: "neutral" };
  }
  return { text: env.I18n.T("panel.badge.remote"), variant: "neutral" };
}

/**
 * @param {any} env
 * @param {any} device
 * @returns {string}
 */
function deviceStateLabel(env, device) {
  if (!device) return "";
  const key = `device.state.${device.state || "unknown"}`;
  return env.I18n.T(key);
}

/**
 * @param {any} env
 * @param {string} actor
 * @returns {string}
 */
function actorLabel(env, actor) {
  if (actor === "human") return env.I18n.T("action.human");
  if (actor === "system") return env.I18n.T("action.system");
  return env.I18n.T("action.agent");
}

/**
 * @param {any} env
 * @param {string} action
 * @returns {string}
 */
function actionLabel(env, action) {
  const key = String(action || "").toLowerCase();
  /** @type {Record<string, string>} */
  const map = {
    screenshot: "action.screenshot",
    tap: "action.tap",
    swipe: "action.swipe",
    longpress: "action.longPress",
    "long-press": "action.longPress",
    install: "action.install",
    formfactor: "action.formFactor",
    "form-factor": "action.formFactor",
    crash: "action.crash",
    launch: "action.launch",
    openurl: "action.openUrl",
    rotate: "action.rotate",
    type: "action.type",
    key: "action.key",
  };
  if (Object.prototype.hasOwnProperty.call(map, key)) {
    return env.I18n.T(map[key]);
  }
  return action ? String(action) : env.I18n.T("action.screenshot");
}

/**
 * @param {any} env
 * @param {any} crash
 * @returns {string}
 */
function crashSummary(env, crash) {
  if (!crash) return "";
  const processName = crash.processName || crash.packageName || "";
  const exception = crash.exception || crash.summary || "";
  if (processName) {
    return env.I18n.T("screen.crash.summary", { process: processName, exception });
  }
  return exception;
}

/**
 * @param {string} level
 * @returns {LogLevelColor}
 */
function logLevelColor(level) {
  if (level === "E" || level === "F") return "status-danger";
  if (level === "W") return "status-warning";
  if (level === "I") return "text-base";
  return "text-muted";
}

/**
 * @param {any} env
 * @param {any} entry
 * @returns {any[]}
 */
function allDevices(env, entry) {
  /** @type {any[]} */
  const out = [];
  const seen = new Set();
  /** @param {any} d */
  const add = (d) => {
    if (!d || typeof d !== "object") return;
    const key = d.id || `${d.source || ""}:${d.serial || ""}:${d.name || ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(d);
  };
  const local = env.localAdb ? env.localAdb.cachedDevices() : [];
  for (const d of entry.devices) add(d);
  for (const d of local) add(d);
  return out;
}

/**
 * @param {any} env
 * @param {any} entry
 * @returns {any[]}
 */
function mergeAvds(env, entry) {
  /** @param {any} a */
  const rank = (a) => (a.state === "running" ? 2 : a.state === "booting" ? 1 : 0);
  /** @type {Map<string, any>} */
  const byName = new Map();
  /** @param {any} a */
  const add = (a) => {
    if (!a || typeof a !== "object" || !a.name) return;
    const prev = byName.get(a.name);
    // The same AVD can be listed by the server and this computer: the livelier wins.
    if (!prev || rank(a) > rank(prev)) byName.set(a.name, a);
  };
  for (const a of entry.avds) add(a);
  const local = env.localAdb ? env.localAdb.cachedAvds() : [];
  for (const a of local) add(a);
  return Array.from(byName.values());
}

/**
 * How the Agent control should look for the attached device and its policy.
 * @param {any} env
 * @param {any} entry
 * @returns {{ attached: boolean, on: boolean, tone: "success" | "warning" | "danger" | undefined, help: string }}
 */
function agentControlState(env, entry) {
  const I18n = env.I18n;
  const attached = !!(entry.attached && entry.device);
  if (!attached) {
    return { attached, on: false, tone: undefined, help: I18n.T("panel.header.attachFirst") };
  }
  const on = entry.agentAccess === true;
  const policy = entry.device.agentPolicy;
  if (policy === "blocked") {
    return { attached, on, tone: "danger", help: I18n.T("panel.header.agentBlocked") };
  }
  if (policy === "protected") {
    return { attached, on, tone: "warning", help: I18n.T("panel.header.agentProtected") };
  }
  return {
    attached,
    on,
    tone: on ? "success" : undefined,
    help: on ? I18n.T("panel.header.agentAccessOn") : I18n.T("panel.header.agentAccessOff"),
  };
}

/**
 * @param {any} env
 * @param {any} entry
 */
async function toggleAgentAccess(env, entry) {
  const I18n = env.I18n;
  if (!entry.attached || !entry.device) {
    env.Toast.Info(I18n.T("panel.header.attachFirst"));
    return;
  }
  const enable = entry.agentAccess !== true;
  if (enable && entry.device.agentPolicy === "blocked") {
    // Config forbids agent control of this device; turning access on would mislead.
    env.Toast.Info(I18n.T("panel.header.agentBlocked"));
    return;
  }
  try {
    await env.state.setAgentAccess(entry, enable);
    if (enable && entry.device && entry.device.agentPolicy === "protected") {
      env.Toast.Info(I18n.T("panel.header.agentProtected"));
    }
  } catch (err) {
    env.Toast.Error(I18n.T("toast.action.failed"), errorMessage(err));
  }
}

/**
 * The newest log entries matching the level, crash and text filters, oldest first.
 * @param {any} env
 * @param {any} entry
 * @param {number} [limit] Most entries returned. Defaults to LOG_DISPLAY_LIMIT.
 * @returns {any[]}
 */
function filteredLogs(env, entry, limit) {
  const max = typeof limit === "number" && limit > 0 ? limit : LOG_DISPLAY_LIMIT;
  const level = entry.logLevel || "all";
  const allowed =
    level === "error"
      ? ["E", "F"]
      : level === "warn"
        ? ["W", "E", "F"]
        : level === "info"
          ? ["I", "W", "E", "F"]
          : null;
  const filter = String(env.editors.logFilter.Text() || "").trim().toLowerCase();
  /** @type {any[]} */
  const out = [];
  const logs = Array.isArray(entry.logs) ? entry.logs : [];
  for (let i = logs.length - 1; i >= 0 && out.length < max; i -= 1) {
    const item = logs[i];
    if (!item) continue;
    if (allowed && !allowed.includes(item.level)) continue;
    if (entry.crashOnly) {
      const crashLike =
        item.level === "E" ||
        item.level === "F" ||
        /AndroidRuntime|FATAL EXCEPTION/i.test(`${item.tag || ""} ${item.message || ""}`) ||
        /Exception|FATAL EXCEPTION/.test(item.message || "");
      if (!crashLike) continue;
    }
    if (filter && !`${item.tag || ""} ${item.message || ""} ${item.raw || ""}`.toLowerCase().includes(filter)) {
      continue;
    }
    out.push(item);
  }
  return out.reverse();
}

/**
 * The filmstrip entries whose images the screen tab shows now: the previewed frame,
 * then the newest cards that fit the tray width.
 * @param {any} entry
 * @param {number} width
 * @returns {string[]}
 */
function visibleFilmstripIds(entry, width) {
  /** @type {string[]} */
  const ids = [];
  if (entry.mode !== "screen") return ids;
  const selected = entry.selectedFilmstripId || "";
  if (selected) ids.push(selected);
  if (!entry.filmstripOpen) return ids;
  const fit = Math.ceil(Math.max(0, (width || 440) - 20) / FILMSTRIP_CARD_STRIDE) + 1;
  const count = Math.max(2, Math.min(8, fit));
  const items = entry.filmstrip;
  for (let i = items.length - 1, added = 0; i >= 0 && added < count; i -= 1) {
    if (items[i].id === selected) continue;
    ids.push(items[i].id);
    added += 1;
  }
  return ids;
}

/**
 * Reads the load state of already-decoded filmstrip images so the panel redraws when
 * they land. Only reads the cache: it never fetches or decodes anything.
 * @param {any} env
 * @param {any} entry
 * @returns {string}
 */
function collectImageStatusKey(env, entry) {
  if (entry.mode !== "screen") return "";
  const parts = [];
  /** @type {Set<string>} */
  const ids = new Set();
  if (entry.selectedFilmstripId) ids.add(entry.selectedFilmstripId);
  if (entry.filmstripOpen) {
    for (const item of entry.filmstrip) ids.add(item.id);
  }
  for (const id of ids) {
    const img = env.state.peekFilmstripImage(entry, id);
    if (img) parts.push(`${id}:${env.Images.State(img).status}`);
  }
  return parts.join(",");
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {any} apk
 * @returns {Promise<void>}
 */
async function installApkFromCard(env, entry, apk) {
  try {
    await env.state.installApk(entry, apk.relativePath, true);
    const name = apk.label || (apk.relativePath ? String(apk.relativePath).split("/").pop() : "") || apk.packageName || "";
    env.Toast.Success(env.I18n.T("apps.installed", { name }));
  } catch (err) {
    env.Toast.Error(env.I18n.T("toast.install.failed"), errorMessage(err));
  }
}

/**
 * @param {any} env
 * @param {any} entry
 * @returns {Promise<void>}
 */
async function launchPackageFromInput(env, entry) {
  const packageName = String(env.editors.package.Text() || "").trim();
  if (!packageName) {
    env.Toast.Error(env.I18n.T("toast.error.title"), env.I18n.T("apps.packageRequired"));
    return;
  }
  if (!deviceReady(entry)) {
    toastNotReady(env, entry);
    return;
  }
  try {
    await env.state.apkCall(entry, ["launch", "start"], { packageName });
    env.Toast.Success(env.I18n.T("apps.launched", { package: packageName }));
  } catch (err) {
    env.Toast.Error(env.I18n.T("toast.launch.failed"), errorMessage(err));
  }
}

/**
 * @param {any} env
 * @param {any} entry
 * @returns {Promise<void>}
 */
async function openUrlFromInput(env, entry) {
  const url = String(env.editors.url.Text() || "").trim();
  if (!url) {
    env.Toast.Error(env.I18n.T("toast.error.title"), env.I18n.T("apps.urlRequired"));
    return;
  }
  if (!deviceReady(entry)) {
    toastNotReady(env, entry);
    return;
  }
  try {
    await env.state.apkCall(entry, ["openUrl", "open-url", "url", "open"], { url });
    env.Toast.Success(env.I18n.T("apps.urlOpened"));
  } catch (err) {
    env.Toast.Error(env.I18n.T("toast.action.failed"), errorMessage(err));
  }
}

/**
 * @param {any} env
 * @param {any} entry
 */
function copyLogs(env, entry) {
  const logs = filteredLogs(env, entry, entry.logs.length);
  const text = logs
    .map((item) => item.raw || `${item.timestamp || ""} ${item.level || ""} ${item.tag || ""}: ${item.message || ""}`)
    .join("\n");
  env.System.CopyText(text);
  env.Toast.Success(env.I18n.T("logs.copied"));
}

/**
 * @param {any} env
 * @param {any} entry
 */
async function clearLogsWithToast(env, entry) {
  const ok = await env.state.clearLogcat(entry);
  if (ok) env.Toast.Success(env.I18n.T("logs.cleared"));
}

/**
 * @param {any} env
 * @param {any} entry
 */
async function clearFilmstripWithToast(env, entry) {
  const ok = await env.state.clearFilmstrip(entry);
  if (ok) env.Toast.Success(env.I18n.T("filmstrip.cleared"));
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {string} kind
 * @param {Record<string, any>} params
 */
async function sendHuman(env, entry, kind, params) {
  try {
    await env.state.performHumanInput(entry, kind, params);
  } catch (err) {
    env.Toast.Error(env.I18n.T("toast.action.failed"), errorMessage(err));
  }
}

/**
 * Turns the display on, then refreshes the device so the screen-off notice clears.
 * @param {any} env
 * @param {any} entry
 */
async function wakeScreen(env, entry) {
  await sendHuman(env, entry, "key", { key: "wakeup" });
  // Metadata reports the new screen state only once the display is on.
  task.delay(0.8, () => {
    void env.state.refreshState(entry.sessionId);
    void env.state.refreshDevices(entry.sessionId, true);
  });
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {string} preset
 * @param {{ width?: number, height?: number, density?: number }} [custom]
 */
async function applyFormFactorWithToast(env, entry, preset, custom) {
  try {
    await env.state.applyFormFactor(entry, preset, custom);
    env.Toast.Success(env.I18n.T("formFactor.applied"));
  } catch (err) {
    env.Toast.Error(env.I18n.T("devices.formFactors.applyFailed"), errorMessage(err));
  }
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {any} avd
 */
async function startAvdFromList(env, entry, avd) {
  const settings = env.state.getSettings();
  try {
    await env.state.avdCall(entry, ["start"], { name: avd.name, headless: settings.headless });
    env.Toast.Info(env.I18n.T("devices.avds.started", { name: avd.name }));
    void env.state.refreshDevices(entry.sessionId, true);
  } catch (err) {
    env.Toast.Error(env.I18n.T("toast.avd.startFailed"), errorMessage(err));
  }
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {any} avd
 */
async function stopAvdFromList(env, entry, avd) {
  try {
    await env.state.avdCall(entry, ["stop"], { name: avd.name, confirm: true });
    env.Toast.Info(env.I18n.T("devices.avds.stoppedToast", { name: avd.name }));
    void env.state.refreshDevices(entry.sessionId, true);
  } catch (err) {
    env.Toast.Error(env.I18n.T("toast.avd.stopFailed"), errorMessage(err));
  }
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {any} avd
 */
async function restartAvdFromList(env, entry, avd) {
  const settings = env.state.getSettings();
  try {
    await env.state.avdCall(entry, ["restart"], {
      name: avd.name,
      headless: settings.headless,
      confirm: true,
    });
    env.Toast.Info(env.I18n.T("devices.avds.restarted", { name: avd.name }));
    void env.state.refreshDevices(entry.sessionId, true);
  } catch (err) {
    env.Toast.Error(env.I18n.T("toast.avd.restartFailed"), errorMessage(err));
  }
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {any} avd
 */
async function wipeAvdFromList(env, entry, avd) {
  const confirmed = await env.Dialog.ConfirmAsync({
    title: env.I18n.T("devices.avds.wipeConfirmTitle", { name: avd.name }),
    body: env.I18n.T("devices.avds.wipeConfirmBody"),
    confirmLabel: env.I18n.T("devices.avds.wipeConfirmAction"),
    cancelLabel: env.I18n.T("common.cancel"),
    destructive: true,
  });
  if (!confirmed) return;
  try {
    await env.state.avdCall(entry, ["wipe"], { name: avd.name, confirm: true });
    env.Toast.Success(env.I18n.T("devices.avds.wiped", { name: avd.name }));
    void env.state.refreshDevices(entry.sessionId, true);
  } catch (err) {
    env.Toast.Error(env.I18n.T("toast.avd.wipeFailed"), errorMessage(err));
  }
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {"pair" | "connect" | "discover"} action
 */
async function wirelessAction(env, entry, action) {
  const address = String(env.editors.wirelessAddress.Text() || "").trim();
  const code = String(env.editors.wirelessCode.Text() || "").trim();
  try {
    if (action === "pair") {
      if (!address || !code) {
        env.Toast.Error(env.I18n.T("toast.error.title"), env.I18n.T("wireless.missingPair"));
        return;
      }
      await env.rpc("wireless", { sessionID: entry.sessionId, action: "pair", address, code });
      env.Toast.Success(env.I18n.T("wireless.pairSuccess", { address }));
    } else if (action === "connect") {
      if (!address) {
        env.Toast.Error(env.I18n.T("toast.error.title"), env.I18n.T("wireless.missingAddress"));
        return;
      }
      await env.rpc("wireless", { sessionID: entry.sessionId, action: "connect", address });
      env.Toast.Success(env.I18n.T("wireless.connectSuccess", { address }));
    } else {
      const out = await env.state.wirelessCall(
        entry,
        ["discover", "mdns", "discoverMdns", "list"],
        {},
      );
      let services = [];
      if (Array.isArray(out)) services = out;
      else if (out && typeof out === "object") {
        if (Array.isArray(out.services)) services = out.services;
        else if (Array.isArray(out.devices)) services = out.devices;
      }
      if (services.length === 0) {
        env.Toast.Info(env.I18n.T("wireless.discoverEmpty"));
      } else {
        const first = services[0];
        const addr =
          first && typeof first === "object"
            ? String(first.address || first.addressPort || first.hostPort || first.addressWithPort || "")
            : "";
        if (addr) env.editors.wirelessAddress.SetText(addr);
        env.Toast.Success(env.I18n.T("wireless.discoverSuccess", { count: services.length }));
      }
    }
    void env.state.refreshDevices(entry.sessionId, true);
  } catch (err) {
    env.Toast.Error(env.I18n.T("toast.wireless.failed"), errorMessage(err));
  }
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {any} device
 */
async function pickDevice(env, entry, device) {
  env.Popover.Close();
  if (entry.attached && entry.device && entry.device.id === device.id) {
    try {
      await env.state.detachDevice(entry);
      env.Toast.Info(env.I18n.T("toast.detached"));
    } catch (err) {
      env.Toast.Error(env.I18n.T("toast.detachFailed"), errorMessage(err));
    }
    return;
  }
  try {
    await env.state.attachDevice(entry, { deviceId: device.id, boot: false });
    env.Toast.Success(env.I18n.T("toast.attached", { name: device.name }));
    void env.state.refreshDevices(entry.sessionId, false);
  } catch (err) {
    env.Toast.Error(env.I18n.T("toast.attachFailed"), errorMessage(err));
  }
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {any} avd
 */
async function pickAvd(env, entry, avd) {
  env.Popover.Close();
  try {
    await env.state.attachDevice(entry, { avdName: avd.name, boot: true });
    env.Toast.Info(env.I18n.T("devices.avds.started", { name: avd.name }));
  } catch (err) {
    env.Toast.Error(env.I18n.T("toast.avd.startFailed"), errorMessage(err));
  }
}

/**
 * @param {any} env
 * @param {any} entry
 */
async function startFirstStoppedAvd(env, entry) {
  const stopped = mergeAvds(env, entry).filter((a) => a.state === "stopped");
  if (stopped.length > 0) {
    await pickAvd(env, entry, stopped[0]);
    return;
  }
  openDevicePicker(env, entry, `android-picker-${entry.sessionId}`);
}

/**
 * @param {any} env
 * @param {any} entry
 */
async function refreshNow(env, entry) {
  if (env.localAdb) void env.localAdb.refresh(true);
  const [stateOk, devicesOk] = await Promise.all([
    env.state.refreshState(entry.sessionId),
    env.state.refreshDevices(entry.sessionId, true),
    env.state.loadFilmstrip(entry),
  ]);
  if (stateOk && devicesOk) {
    env.Toast.Success(env.I18n.T("toast.refreshed"));
  } else {
    env.Toast.Error(env.I18n.T("toast.error.title"), entry.lastRefreshError || undefined);
  }
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {string} anchorKey
 */
async function openFormFactorMenu(env, entry, anchorKey) {
  const I18n = env.I18n;
  /** @type {MenuEntry[]} */
  const items = [];
  for (const preset of FORM_FACTOR_PRESETS) {
    items.push({
      id: preset.id,
      title: I18n.T(preset.nameKey),
      icon: preset.id === "native" ? "refresh" : "android-fold",
      checked: entry.activeFormFactor === preset.id,
    });
  }
  items.push({ kind: "separator" });
  items.push({ id: "custom", title: I18n.T("devices.formFactors.custom"), icon: "outline-sliders", checked: entry.activeFormFactor === "custom" });
  const picked = await env.Menu.OpenAsync({
    anchorKey,
    side: "bottom",
    align: "end",
    label: I18n.T("panel.header.formFactor"),
    items,
  });
  if (!picked) return;
  if (picked === "custom") {
    openCustomFormFactorDialog(env, entry);
    return;
  }
  await applyFormFactorWithToast(env, entry, picked);
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {string} anchorKey
 */
async function openOverflowMenu(env, entry, anchorKey) {
  const I18n = env.I18n;
  const attached = entry.attached && !!entry.device;
  const agent = agentControlState(env, entry);
  const blocked = attached && entry.device.agentPolicy === "blocked";
  /** @type {MenuEntry[]} */
  const items = [
    {
      id: "agent-access",
      title: I18n.T("menu.agentAccess"),
      icon: "brain",
      checked: agent.attached && agent.on,
      // A blocked device may only have access turned off.
      enabled: attached && !(blocked && !agent.on),
    },
    {
      id: "screenshot",
      title: I18n.T("menu.screenshot"),
      icon: "outline-photo",
      enabled: deviceReady(entry) && !entry.busy,
    },
    {
      id: "filmstrip",
      title: I18n.T("menu.filmstrip"),
      icon: "android-filmstrip",
      checked: entry.filmstripOpen === true,
    },
    {
      id: "detach",
      title: I18n.T("menu.detach"),
      icon: "close",
      enabled: attached && !entry.busy,
      danger: true,
    },
    { kind: "separator" },
    { id: "refresh", title: I18n.T("menu.refresh"), icon: "refresh" },
    { id: "wireless", title: I18n.T("menu.wireless"), icon: "link" },
    { id: "manage", title: I18n.T("menu.manageDevices"), icon: "android-device" },
    { id: "settings", title: I18n.T("menu.settings"), icon: "settings-gear" },
  ];
  const picked = await env.Menu.OpenAsync({
    anchorKey,
    side: "bottom",
    align: "end",
    label: I18n.T("panel.header.menu"),
    items,
  });
  if (!picked) return;
  if (picked === "agent-access") {
    await toggleAgentAccess(env, entry);
  } else if (picked === "screenshot") {
    void env.state.sendScreenshotToChat(entry);
  } else if (picked === "filmstrip") {
    env.state.setFilmstripOpen(entry.sessionId, !entry.filmstripOpen);
  } else if (picked === "detach") {
    try {
      await env.state.detachDevice(entry);
      env.Toast.Info(env.I18n.T("toast.detached"));
    } catch (err) {
      env.Toast.Error(env.I18n.T("toast.detachFailed"), errorMessage(err));
    }
  } else if (picked === "refresh") {
    void refreshNow(env, entry);
  } else if (picked === "wireless") {
    openWirelessDialog(env, entry);
  } else if (picked === "manage") {
    env.state.setMode(entry.sessionId, "devices");
  } else if (picked === "settings") {
    env.Layout.OpenSettings("android-panel");
  }
}

/**
 * @param {any} env
 * @param {any} entry
 * @returns {string}
 */
function statsText(env, entry) {
  const I18n = env.I18n;
  const parts = [];
  if (entry.fps > 0) parts.push(I18n.T("screen.stats.fps", { fps: entry.fps }));
  if (entry.codec) parts.push(entry.codec);
  if (entry.modeLabel) {
    if (entry.modeLabel === "Local") {
      parts.push(I18n.T("screen.stats.local"));
    } else {
      parts.push(`${I18n.T(env.isLocalServer() ? "screen.stats.local" : "screen.stats.remote")} ${entry.modeLabel}`);
    }
  }
  return parts.join(" · ");
}

/**
 * @param {any} env
 * @param {any} entry
 * @returns {string}
 */
function agentBannerText(env, entry) {
  const busy = entry.busy;
  if (!busy) return env.I18n.T("screen.agentDrivingGeneric");
  const actor = actorLabel(env, busy.actor || "agent");
  const action = busy.action || env.I18n.T("action.working");
  return env.I18n.T("screen.agentDriving", { actor, action });
}

/**
 * @param {any} env
 * @param {any} entry
 * @returns {{ down: (event: any) => void, move: (event: any) => void, up: (event: any) => void, scroll: (event: any) => void, keyDown: (event: any) => void }}
 */
function createSurfaceHandlers(env, entry) {
  return {
    down(event) {
      if (!canInteract(entry)) return;
      if (event && event.button && event.button !== "left" && event.button !== "none") return;
      const disp = env.state.displaySize(entry);
      const pt = surfacePointToDevice(event, disp.width, disp.height);
      if (!pt) return;
      entry.pointerState = {
        x: pt.x,
        y: pt.y,
        nx: pt.nx,
        ny: pt.ny,
        x2: pt.x,
        y2: pt.y,
        nx2: pt.nx,
        ny2: pt.ny,
        downAt: env.System.Now(),
      };
    },
    move(event) {
      const st = entry.pointerState;
      if (!st) return;
      const disp = env.state.displaySize(entry);
      const pt = surfacePointToDevice(event, disp.width, disp.height);
      if (!pt) return;
      st.x2 = pt.x;
      st.y2 = pt.y;
      st.nx2 = pt.nx;
      st.ny2 = pt.ny;
    },
    up(event) {
      const st = entry.pointerState;
      entry.pointerState = null;
      if (!st) return;
      if (!canInteract(entry)) return;
      const disp = env.state.displaySize(entry);
      const upPt = surfacePointToDevice(event, disp.width, disp.height);
      const end = upPt || { x: st.x2, y: st.y2, nx: st.nx2, ny: st.ny2 };
      const elapsed = Math.max(0, env.System.Now() - st.downAt);
      const gesture = classifyPointerGesture(
        { x: st.x, y: st.y, nx: st.nx, ny: st.ny },
        { x: end.x, y: end.y, nx: end.nx, ny: end.ny },
        elapsed,
      );
      if (gesture.kind === "swipe") {
        void sendHuman(env, entry, "swipe", {
          x1: gesture.x1,
          y1: gesture.y1,
          x2: gesture.x2,
          y2: gesture.y2,
          durationMs: Math.max(120, Math.min(1500, gesture.durationMs)),
        });
      } else if (gesture.kind === "long-press") {
        void sendHuman(env, entry, "longPress", {
          x: gesture.x2,
          y: gesture.y2,
          durationMs: Math.max(550, gesture.durationMs),
        });
      } else {
        void sendHuman(env, entry, "tap", { x: gesture.x2, y: gesture.y2 });
      }
    },
    scroll(event) {
      if (!canInteract(entry)) return;
      if (entry.pointerState) return;
      const current = env.System.Now();
      if (entry.lastScrollAt && current - entry.lastScrollAt < 110) return;
      const disp = env.state.displaySize(entry);
      const swipe = scrollEventToSwipe(event, disp.width, disp.height);
      if (!swipe) return;
      entry.lastScrollAt = current;
      void sendHuman(env, entry, "swipe", swipe);
    },
    keyDown(event) {
      if (!canInteract(entry)) return;
      const mapped = mapSurfaceKeyEvent(event);
      if (!mapped) return;
      if (mapped.kind === "type") {
        void sendHuman(env, entry, "type", { text: mapped.text });
      } else {
        void sendHuman(env, entry, "key", { key: mapped.key });
      }
    },
  };
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {{ width: number, height: number }} dims
 */
function buildHeader(env, entry, dims) {
  const I18n = env.I18n;
  const sid = entry.sessionId;
  const narrow = dims.width > 0 && dims.width < 360;
  const device = entry.device;
  const attached = entry.attached && !!device;
  const pickerKey = `android-picker-${sid}`;
  /** @type {"text-faint" | "status-warning" | "status-success" | "status-danger"} */
  const dotColor = !attached
    ? "text-faint"
    : entry.busy
      ? "status-warning"
      : device && device.state === "device"
        ? "status-success"
        : "status-danger";
  const badge = attached ? badgeForDevice(env, device) : null;

  const picker = ui.row(
    {
      key: pickerKey,
      role: "button",
      label: I18n.T("panel.header.devicePicker"),
      help: I18n.T("panel.header.devicePicker"),
      focusable: true,
      grow: 1,
      shrink: true,
      minW: 0,
      h: 28,
      px: 6,
      gap: 6,
      align: "center",
      radius: 5,
      hover: "surface-hover",
      press: "surface-press",
      hoverTransition: "instant",
      onPress: () => openDevicePicker(env, entry, pickerKey),
    },
    [
      ui.box({ w: 8, h: 8, radius: 4, fill: dotColor }),
      ui.text(attached && device ? device.name : I18n.T("panel.header.noDevice"), {
        size: 13,
        weight: "medium",
        color: "text-strong",
        truncate: true,
        noWrap: true,
        shrink: true,
        minW: 0,
        grow: 1,
      }),
      attached && badge && !narrow
        ? ui.badge({
            key: `android-badge-${sid}`,
            text: badge.text,
            variant: badge.variant,
            mono: true,
            standard: true,
          })
        : null,
      ui.icon("chevron-down", { size: 12, color: "icon-weak" }),
    ],
  );

  const children = [picker];
  if (!narrow) {
    children.push(
      ui.iconButton({
        key: `android-refresh-${sid}`,
        icon: "refresh",
        size: "small",
        variant: "ghost-muted",
        label: I18n.T("panel.header.refresh"),
        help: I18n.T("panel.header.refresh"),
        disabled: entry.loadingDevices === true,
        onPress: () => {
          void refreshNow(env, entry);
        },
      }),
    );
  }
  children.push(
    ui.iconButton({
      key: `android-pause-${sid}`,
      icon: entry.paused ? "android-play" : "android-pause",
      size: "small",
      variant: "ghost-muted",
      label: entry.paused ? I18n.T("panel.header.play") : I18n.T("panel.header.pause"),
      help: entry.paused ? I18n.T("panel.header.play") : I18n.T("panel.header.pause"),
      pressed: entry.paused === true,
      onPress: () => env.state.setPaused(sid, !entry.paused),
    }),
  );
  if (!narrow) {
    children.push(
      ui.iconButton({
        key: `android-formfactor-${sid}`,
        icon: "android-fold",
        size: "small",
        variant: "ghost-muted",
        label: I18n.T("panel.header.formFactor"),
        help: I18n.T("panel.header.formFactor"),
        disabled: !deviceReady(entry),
        onPress: () => {
          void openFormFactorMenu(env, entry, `android-formfactor-${sid}`);
        },
      }),
    );
  }
  children.push(
    ui.iconButton({
      key: `android-filmstrip-${sid}`,
      icon: "android-filmstrip",
      size: "small",
      variant: entry.filmstripOpen ? "neutral" : "ghost-muted",
      label: I18n.T("panel.header.filmstrip"),
      help: I18n.T("panel.header.filmstrip"),
      pressed: entry.filmstripOpen === true,
      onPress: () => env.state.setFilmstripOpen(sid, !entry.filmstripOpen),
    }),
  );
  const agent = agentControlState(env, entry);
  if (narrow) {
    children.push(
      ui.iconButton({
        key: `android-agent-${sid}`,
        icon: "brain",
        size: "small",
        variant: agent.on ? "neutral" : "ghost-muted",
        label: I18n.T("panel.header.agentAccess"),
        help: agent.help,
        pressed: agent.on,
        disabled: !agent.attached,
        onPress: () => {
          void toggleAgentAccess(env, entry);
        },
      }),
    );
  } else {
    // A pill cannot be disabled: unattached it stays muted and explains itself on press.
    children.push(
      ui.pill({
        key: `android-agent-${sid}`,
        text: I18n.T("panel.header.agentShort"),
        icon: "brain",
        pressed: agent.on,
        tone: agent.tone,
        label: I18n.T("panel.header.agentAccess"),
        help: agent.help,
        opacity: agent.attached ? undefined : 0.6,
        onPress: () => {
          void toggleAgentAccess(env, entry);
        },
      }),
    );
  }
  children.push(
    ui.iconButton({
      key: `android-overflow-${sid}`,
      icon: "outline-dots",
      size: "small",
      variant: "ghost-muted",
      label: I18n.T("panel.header.menu"),
      help: I18n.T("panel.header.menu"),
      onPress: () => {
        void openOverflowMenu(env, entry, `android-overflow-${sid}`);
      },
    }),
  );

  return ui.frame(
    {
      key: "android-header",
      direction: "row",
      w: "full",
      h: 40,
      px: 8,
      gap: 2,
      align: "center",
      fill: "bg-strong",
      border: "border-weak",
      borderSides: [0, 0, 1, 0],
      focusGroup: true,
    },
    children,
  );
}

/**
 * @param {any} env
 * @param {any} entry
 */
function buildTabs(env, entry) {
  const I18n = env.I18n;
  const apkCount = entry.apks.length;
  /** @type {UiTabItem[]} */
  const items = [
    { id: "screen", icon: "monitor", label: I18n.T("tabs.screen") },
    { id: "apps", icon: "grid-plus", label: I18n.T("tabs.apps") },
    { id: "logs", icon: "outline-console", label: I18n.T("tabs.logs") },
    { id: "devices", icon: "android-device", label: I18n.T("tabs.devices") },
  ];
  if (apkCount > 0) items[1].badge = String(apkCount);
  if (entry.latestCrash) items[2].badge = "!";
  // A fixed-height bar keeps the tabs visible however tall the active tab grows.
  return ui.frame(
    {
      key: "android-tabs-bar",
      direction: "row",
      w: "full",
      h: 32,
      px: 8,
      align: "center",
      fill: "bg-base",
      border: "border-weak",
      borderSides: [0, 0, 1, 0],
    },
    [
      ui.tabs({
        key: "android-tabs",
        items,
        value: entry.mode,
        variant: "underline",
        size: "small",
        w: "full",
        onChange: (event) => {
          if (event.value) env.state.setMode(entry.sessionId, event.value);
        },
      }),
    ],
  );
}

/**
 * @param {any} env
 * @param {any} entry
 */
function buildCrashStrip(env, entry) {
  const I18n = env.I18n;
  const crash = entry.latestCrash;
  const top = ui.row({ w: "full", align: "center", gap: 8, shrink: true }, [
    ui.icon("warning", { size: 16, color: "status-danger" }),
    ui.col({ grow: 1, shrink: true, minW: 0, gap: 1 }, [
      ui.text(I18n.T("screen.crash.title"), {
        size: 12,
        weight: "semibold",
        color: "status-danger",
        noWrap: true,
        truncate: true,
      }),
      ui.text(crashSummary(env, crash), {
        size: 11,
        color: "text-weak",
        noWrap: true,
        truncate: true,
      }),
    ]),
    ui.iconButton({
      key: `crash-dismiss-${entry.sessionId}`,
      icon: "close",
      size: "small",
      variant: "ghost-muted",
      label: I18n.T("screen.crash.dismiss"),
      help: I18n.T("screen.crash.dismiss"),
      onPress: () => env.state.dismissCrash(entry),
    }),
  ]);
  return ui.frame(
    {
      key: "android-crash-strip",
      direction: "col",
      w: "full",
      px: 10,
      py: 8,
      gap: 6,
      fill: "status-danger-bg",
      border: "border-weak",
      borderSides: [0, 0, 1, 0],
    },
    [
      top,
      ui.row({ w: "full" }, [
        ui.button({
          key: `crash-send-${entry.sessionId}`,
          text: I18n.T("screen.crash.send"),
          icon: "speech-bubble",
          variant: "danger",
          size: "small",
          onPress: () => {
            void env.state.sendCrashToChat(entry);
          },
        }),
      ]),
    ],
  );
}

/**
 * @param {any} env
 * @param {any} entry
 */
function buildBootingStage(env, entry) {
  const I18n = env.I18n;
  return ui.col(
    {
      key: "android-booting-stage",
      w: "full",
      maxW: 340,
      center: true,
      gap: 10,
      pad: 16,
    },
    [
      ui.loader({ size: 24 }),
      ui.shimmer(I18n.T("screen.booting.title"), {
        size: 14,
        weight: "semibold",
        color: "text-strong",
        textAlign: "center",
      }),
      ui.text(
        entry.bootingAvd
          ? I18n.T("screen.booting.avd", { name: entry.bootingAvd })
          : I18n.T("screen.booting.hint"),
        { size: 12, lineHeight: 18, color: "text-muted", textAlign: "center", wrap: true },
      ),
      ui.button({
        key: "booting-cancel",
        text: I18n.T("screen.booting.cancel"),
        variant: "neutral",
        size: "small",
        onPress: () => {
          void env.state.cancelBoot(entry);
        },
      }),
    ],
  );
}

/**
 * The stage for an attached device that is not online: unauthorized, offline,
 * still connecting, or in recovery/bootloader.
 * @param {any} env
 * @param {any} entry
 */
function buildDeviceStateStage(env, entry) {
  const I18n = env.I18n;
  const device = entry.device;
  const state = String(device.state || "unknown");
  const waiting = state === "authorizing" || state === "connecting";
  const message =
    state === "unauthorized"
      ? I18n.T("screen.unauthorized")
      : state === "offline" || state === "detached"
        ? I18n.T("screen.offline")
        : deviceStateLabel(env, device);
  return ui.col(
    {
      key: "android-device-state-stage",
      w: "full",
      maxW: 340,
      center: true,
      gap: 10,
      pad: 16,
      role: "status",
    },
    [
      waiting
        ? ui.loader({ size: 22 })
        : ui.icon("warning", { size: 30, color: state === "unauthorized" ? "status-warning" : "status-danger" }),
      ui.text(device.name || device.serial || I18n.T("panel.title"), {
        size: 14,
        weight: "semibold",
        color: "text-strong",
        textAlign: "center",
        wrap: true,
      }),
      ui.text(message, {
        size: 12,
        lineHeight: 18,
        color: "text-muted",
        textAlign: "center",
        wrap: true,
      }),
      ui.button({
        key: "device-state-refresh",
        text: I18n.T("common.refresh"),
        icon: "refresh",
        variant: "neutral",
        size: "small",
        disabled: entry.loadingDevices === true,
        onPress: () => {
          void refreshNow(env, entry);
        },
      }),
    ],
  );
}

/**
 * A non-blocking notice pinned over the bottom of the live screen while the display is
 * off or locked. The screen underneath stays visible and interactive.
 * @param {any} env
 * @param {any} entry
 * @param {ScreenCondition} condition
 */
function buildScreenNotice(env, entry, condition) {
  const I18n = env.I18n;
  const off = condition === "off";
  const secure = condition === "lockedSecure";
  const title = off ? I18n.T("screen.off") : secure ? I18n.T("screen.lockedSecure") : I18n.T("screen.locked");
  const body = off ? I18n.T("screen.offBody") : secure ? "" : I18n.T("screen.lockedBody");
  return ui.row(
    {
      key: "android-screen-notice",
      pin: { left: 6, right: 6, bottom: 6 },
      align: "center",
      gap: 8,
      pad: 8,
      radius: 6,
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 0.5,
      role: "status",
    },
    [
      off
        ? ui.icon("android-power", { size: 14, color: "icon-weak" })
        : ui.icon("lock", { size: 14, color: "icon-weak" }),
      ui.col({ grow: 1, shrink: true, minW: 0, gap: 1 }, [
        ui.text(title, { size: 11, weight: "semibold", color: "text-strong", wrap: true }),
        body ? ui.text(body, { size: 10, lineHeight: 14, color: "text-muted", wrap: true }) : null,
      ]),
      secure
        ? null
        : ui.button({
            key: "android-wake",
            text: I18n.T("screen.wake"),
            icon: "android-power",
            variant: "neutral",
            size: "small",
            disabled: !canInteract(entry),
            onPress: () => {
              void wakeScreen(env, entry);
            },
          }),
    ],
  );
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {{ width: number, height: number }} dims
 */
function buildEmptyStage(env, entry, dims) {
  const I18n = env.I18n;
  const adb = env.localAdb;
  const tools = adb ? adb.tools() : null;
  const children = [
    ui.icon("android-device", { size: 36, color: "icon-weaker" }),
    ui.text(I18n.T("screen.empty.title"), {
      size: 15,
      weight: "semibold",
      color: "text-strong",
      textAlign: "center",
    }),
    ui.text(I18n.T("screen.empty.body"), {
      size: 12,
      lineHeight: 18,
      color: "text-muted",
      textAlign: "center",
      wrap: true,
    }),
  ];
  if (tools && !tools.adb.runnable) {
    children.push(
      ui.col(
        {
          key: "empty-adb-hint",
          w: "full",
          maxW: 320,
          gap: 6,
          pad: 8,
          radius: 6,
          fill: "status-warning-bg",
          border: "border-weak",
          borderWidth: 0.5,
        },
        [
          ui.text(I18n.T("screen.empty.adbMissing"), {
            size: 11,
            lineHeight: 16,
            color: "status-warning",
            wrap: true,
          }),
          ui.button({
            key: "empty-open-settings",
            text: I18n.T("screen.empty.openSettings"),
            icon: "settings-gear",
            variant: "neutral",
            size: "small",
            onPress: () => env.Layout.OpenSettings("android-panel"),
          }),
        ],
      ),
    );
  }
  children.push(
    ui.row({ w: "full", gap: 6, wrap: true, justify: "center", align: "center" }, [
      ui.button({
        key: "empty-start",
        text: I18n.T("screen.empty.startEmulator"),
        icon: "android-play",
        variant: "contrast",
        size: "small",
        onPress: () => {
          void startFirstStoppedAvd(env, entry);
        },
      }),
      ui.button({
        key: "empty-wireless",
        text: I18n.T("screen.empty.wireless"),
        icon: "link",
        variant: "neutral",
        size: "small",
        onPress: () => openWirelessDialog(env, entry),
      }),
      ui.button({
        key: "empty-refresh",
        text: I18n.T("screen.empty.refresh"),
        icon: "refresh",
        variant: "ghost-muted",
        size: "small",
        onPress: () => {
          void refreshNow(env, entry);
        },
      }),
    ]),
  );
  return ui.col(
    {
      key: "android-empty-stage",
      w: "full",
      maxW: 340,
      center: true,
      gap: 10,
      pad: 16,
    },
    children,
  );
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {{ width: number, height: number }} dims
 * @param {number} paneH
 */
function buildLiveStage(env, entry, dims, paneH) {
  const I18n = env.I18n;
  const device = entry.device;
  const settings = env.state.getSettings();
  const interactive = canInteract(entry);
  const condition = entry.booting ? "" : screenCondition(device);
  const handlers = createSurfaceHandlers(env, entry);
  const disp = env.state.displaySize(entry);
  /** @type {any[]} */
  const screenChildren = [];

  /** @type {UiSurfaceProps} */
  const surfaceProps = {
    key: "android-surface",
    w: "full",
    h: "full",
    fit: "contain",
    placeholder: "bg-base",
    label: I18n.T("screen.label", { name: device ? device.name : I18n.T("panel.title") }),
    focusable: true,
    // Tab, Escape and app shortcuts keep working while the screen has focus.
    captureKeys: false,
    onPointerDown: interactive ? handlers.down : undefined,
    onPointerMove: interactive ? handlers.move : undefined,
    onPointerUp: interactive ? handlers.up : undefined,
    onScroll: interactive ? handlers.scroll : undefined,
    onKeyDown: interactive ? handlers.keyDown : undefined,
  };
  if (entry.surfaceImage) {
    surfaceProps.image = entry.surfaceImage;
  }
  screenChildren.push(ui.surface(surfaceProps));

  if (!entry.surfaceImage) {
    const failing = !!(entry.stream && Number(entry.stream.consecutiveFailures) >= 3);
    /** @type {any[]} */
    const placeholder = [];
    if (entry.paused) {
      placeholder.push(
        ui.icon("android-pause", { size: 24, color: "icon-weaker" }),
        ui.text(I18n.T("screen.stream.paused"), {
          size: 12,
          color: "text-muted",
          textAlign: "center",
          wrap: true,
        }),
      );
    } else if (condition === "off") {
      placeholder.push(
        ui.icon("android-power", { size: 24, color: "icon-weaker" }),
        ui.text(I18n.T("screen.off"), {
          size: 12,
          weight: "semibold",
          color: "text-strong",
          textAlign: "center",
          wrap: true,
        }),
        ui.text(I18n.T("screen.offBody"), {
          size: 11,
          lineHeight: 16,
          color: "text-muted",
          textAlign: "center",
          wrap: true,
        }),
        ui.button({
          key: "android-wake-placeholder",
          text: I18n.T("screen.wake"),
          icon: "android-power",
          variant: "neutral",
          size: "small",
          disabled: !interactive,
          onPress: () => {
            void wakeScreen(env, entry);
          },
        }),
      );
    } else {
      placeholder.push(
        failing ? ui.icon("outline-photo", { size: 22, color: "icon-weaker" }) : ui.loader({ size: 20 }),
        ui.text(failing ? I18n.T("screen.noFrames") : I18n.T("screen.placeholder"), {
          size: 12,
          lineHeight: 18,
          color: "text-muted",
          textAlign: "center",
          wrap: true,
        }),
      );
    }
    screenChildren.push(
      ui.col(
        {
          key: "android-screen-placeholder",
          pin: { left: 0, top: 0, right: 0, bottom: 0 },
          center: true,
          gap: 8,
          pad: 12,
        },
        placeholder,
      ),
    );
  }

  if (
    settings.showTouchTrails !== false &&
    entry.surfaceImage &&
    entry.trails.length > 0 &&
    !entry.booting
  ) {
    const shapes = buildTouchTrailShapes(entry.trails, env.System.Now());
    if (shapes.length > 0) {
      screenChildren.push(
        ui.canvas({
          key: "android-trails",
          pin: { left: 0, top: 0, right: 0, bottom: 0 },
          w: "full",
          h: "full",
          viewBox: [100, 100],
          shapes,
          onPointerDown: interactive ? handlers.down : undefined,
          onPointerMove: interactive ? handlers.move : undefined,
          onPointerUp: interactive ? handlers.up : undefined,
          onScroll: interactive ? handlers.scroll : undefined,
        }),
      );
    }
  }

  if (entry.busy && !entry.booting) {
    screenChildren.push(
      ui.row(
        {
          key: "android-agent-banner",
          pin: { left: 6, right: 6, top: 6 },
          align: "center",
          gap: 6,
          pad: 6,
          radius: 6,
          fill: "status-info-bg",
          border: "border-weak",
          borderWidth: 0.5,
        },
        [
          ui.loader({ size: 12 }),
          ui.text(agentBannerText(env, entry), {
            size: 10,
            weight: "medium",
            color: "text-base",
            truncate: true,
            noWrap: true,
            shrink: true,
            minW: 0,
          }),
        ],
      ),
    );
  }

  // With frames showing, the off or locked notice sits over the bottom of the screen.
  if (condition && entry.surfaceImage) {
    screenChildren.push(buildScreenNotice(env, entry, condition));
  }

  if (entry.booting) {
    screenChildren.push(
      ui.col(
        {
          key: "android-boot-overlay",
          pin: { left: 0, top: 0, right: 0, bottom: 0 },
          center: true,
          gap: 10,
          pad: 14,
          fill: "bg-base",
          opacity: 0.94,
        },
        [
          ui.loader({ size: 22 }),
          ui.shimmer(I18n.T("screen.booting.title"), {
            size: 13,
            weight: "medium",
            color: "text-base",
            textAlign: "center",
          }),
          ui.text(
            entry.bootingAvd ? I18n.T("screen.booting.avd", { name: entry.bootingAvd }) : I18n.T("screen.booting.hint"),
            { size: 11, color: "text-muted", textAlign: "center", wrap: true },
          ),
          ui.button({
            key: "android-boot-cancel",
            text: I18n.T("screen.booting.cancel"),
            variant: "neutral",
            size: "small",
            onPress: () => {
              void env.state.cancelBoot(entry);
            },
          }),
        ],
      ),
    );
  }

  const rowW = Math.max(200, (dims.width || 440) - 16);
  const above = [];
  // Rows above the bezel take height from it, so the bezel is never clipped.
  let aboveH = 0;
  if (entry.error) {
    const errorText = String(entry.error);
    const perLine = Math.max(20, Math.floor((rowW - 40) / 5.5));
    const lines = Math.min(4, Math.max(1, Math.ceil(errorText.length / perLine)));
    aboveH += lines * 14 + 10 + 6;
    above.push(
      ui.row(
        {
          key: "android-stream-error",
          maxW: rowW,
          align: "center",
          gap: 6,
          px: 8,
          py: 5,
          radius: 6,
          fill: "status-danger-bg",
          border: "border-weak",
          borderWidth: 0.5,
        },
        [
          ui.icon("warning", { size: 12, color: "status-danger" }),
          ui.text(errorText, {
            size: 10,
            lineHeight: 14,
            color: "status-danger",
            wrap: true,
            maxLines: 4,
            shrink: true,
            minW: 0,
          }),
        ],
      ),
    );
  }
  if (entry.paused && entry.surfaceImage) {
    aboveH += 22 + 6;
    above.push(
      ui.row(
        {
          key: "android-paused-pill",
          align: "center",
          gap: 5,
          px: 8,
          py: 4,
          radius: 6,
          fill: "surface-1",
          border: "border-weak",
          borderWidth: 0.5,
        },
        [
          ui.icon("android-pause", { size: 11, color: "icon-weak" }),
          ui.text(I18n.T("screen.stream.paused"), { size: 11, color: "text-muted", noWrap: true }),
        ],
      ),
    );
  }

  const layout = computeBezelLayout(
    dims.width,
    Math.max(140, paneH - aboveH),
    disp.width,
    disp.height,
    entry.filmstripOpen,
  );
  const bezel = ui.frame(
    {
      key: "android-bezel",
      w: layout.bezelW,
      h: layout.bezelH,
      pad: layout.bezelPad,
      radius: layout.bezelRadius,
      fill: "bg-strong",
      border: "border-base",
      borderWidth: 1,
      shadow: "floating",
      direction: "box",
    },
    [
      ui.box(
        {
          key: "android-screen",
          w: "full",
          h: "full",
          radius: layout.screenRadius,
          clip: layout.screenRadius,
          fill: "bg-base",
        },
        screenChildren,
      ),
    ],
  );

  return ui.col(
    {
      key: "android-live-stage",
      align: "center",
      justify: "center",
      gap: 6,
      w: "full",
      h: "full",
      px: 8,
      py: 8,
    },
    [...above, bezel],
  );
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {any} item
 * @param {{ width: number, height: number, bezelW: number, bezelH: number, bezelPad: number, bezelRadius: number, screenRadius: number }} layout
 */
function buildPreviewStage(env, entry, item, layout) {
  const I18n = env.I18n;
  const image = env.state.peekPreviewImage(entry);
  const fetchStatus = env.state.peekFilmstripStatus(entry, item.id);
  const status = image
    ? env.Images.State(image).status
    : fetchStatus === "failed"
      ? "failed"
      : "loading";
  /** @type {any[]} */
  const screenChildren = [];
  if (image && status !== "failed") {
    screenChildren.push(
      ui.image({
        key: "android-preview-image",
        image,
        w: "full",
        h: "full",
        fit: "contain",
        placeholder: "bg-base",
        label: item.label || actionLabel(env, item.action),
      }),
    );
  } else {
    screenChildren.push(
      ui.col({ w: "full", h: "full", center: true, gap: 6, pad: 12 }, [
        status === "loading"
          ? ui.loader({ size: 18 })
          : ui.icon("outline-photo", { size: 24, color: "icon-weaker" }),
        ui.text(status === "loading" ? I18n.T("common.loading") : I18n.T("filmstrip.imageUnavailable"), {
          size: 11,
          color: "text-muted",
          textAlign: "center",
          wrap: true,
        }),
      ]),
    );
  }
  const bezel = ui.frame(
    {
      key: "android-preview-bezel",
      w: layout.bezelW,
      h: layout.bezelH,
      pad: layout.bezelPad,
      radius: layout.bezelRadius,
      fill: "bg-strong",
      border: "border-base",
      borderWidth: 1,
      shadow: "floating",
      direction: "box",
    },
    [
      ui.box(
        {
          key: "android-preview-screen",
          w: "full",
          h: "full",
          radius: layout.screenRadius,
          clip: layout.screenRadius,
          fill: "bg-base",
        },
        screenChildren,
      ),
    ],
  );
  const banner = ui.col(
    {
      key: "android-preview-banner",
      w: "full",
      maxW: 360,
      gap: 6,
      pad: 8,
      radius: 8,
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 0.5,
    },
    [
      ui.row({ w: "full", align: "center", gap: 6 }, [
        ui.icon("android-filmstrip", { size: 14, color: "icon-weak" }),
        ui.col({ grow: 1, shrink: true, minW: 0, gap: 1 }, [
          ui.text(
            I18n.T("screen.preview.title", {
              label: item.label || actionLabel(env, item.action) || I18n.T("filmstrip.title"),
            }),
            { size: 12, weight: "semibold", color: "text-strong", truncate: true, noWrap: true },
          ),
          ui.text(
            `${I18n.T("screen.preview.actor", { actor: actorLabel(env, item.actor) })} · ${I18n.Date(item.capturedAt, "time")}`,
            { size: 11, color: "text-muted", truncate: true, noWrap: true },
          ),
        ]),
      ]),
      ui.row({ w: "full", gap: 6, wrap: true, align: "center" }, [
        ui.button({
          key: "preview-back",
          text: I18n.T("screen.preview.backToLive"),
          icon: "android-play",
          variant: "contrast",
          size: "small",
          onPress: () => env.state.selectFilmstrip(entry, null),
        }),
        ui.button({
          key: "preview-attach",
          text: I18n.T("screen.preview.attach"),
          icon: "speech-bubble",
          variant: "neutral",
          size: "small",
          onPress: () => {
            void env.state.attachFilmstripToChat(entry, item);
          },
        }),
      ]),
    ],
  );
  return ui.col(
    {
      key: "android-preview-stage",
      align: "center",
      justify: "center",
      gap: 8,
      w: "full",
      h: "full",
      px: 8,
      py: 8,
    },
    [banner, bezel],
  );
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {{ width: number, height: number }} dims
 */
function buildFilmstripTray(env, entry, dims) {
  const I18n = env.I18n;
  const items = entry.filmstrip;
  const cards = [];
  const ordered = items.slice().reverse();
  for (const item of ordered) {
    // Only already-decoded images: loading happens after the render (requestFilmstripImages).
    const image = env.state.peekFilmstripImage(entry, item.id);
    const fetchStatus = env.state.peekFilmstripStatus(entry, item.id);
    const selected = entry.selectedFilmstripId === item.id;
    const status = image ? env.Images.State(image).status : "failed";
    const label = item.label || actionLabel(env, item.action);
    const thumb =
      image && status !== "failed"
        ? ui.image({
            key: `film-${item.id}-img`,
            image,
            w: "full",
            h: 58,
            fit: "cover",
            radius: 4,
            placeholder: "surface-2",
            label,
          })
        : ui.row({ key: `film-${item.id}-ph`, w: "full", h: 58, center: true, radius: 4, fill: "surface-2" }, [
            fetchStatus === "loading"
              ? ui.loader({ size: 14 })
              : ui.icon("outline-photo", { size: 18, color: "icon-weaker" }),
          ]);
    cards.push(
      ui.col(
        {
          key: `film-${item.id}`,
          w: 128,
          gap: 4,
          pad: 5,
          radius: 6,
          fill: selected ? "surface-selected" : "surface-1",
          border: selected ? "border-focus" : "border-weak",
          borderWidth: 0.5,
        },
        [
          ui.col(
            {
              key: `film-hit-${item.id}`,
              w: "full",
              gap: 3,
              role: "button",
              focusable: true,
              label: I18n.T("filmstrip.preview", { label }),
              onPress: () => env.state.selectFilmstrip(entry, item.id),
            },
            [
              thumb,
              ui.text(label, {
                size: 11,
                weight: "medium",
                color: "text-strong",
                truncate: true,
                noWrap: true,
              }),
              ui.text(`${actorLabel(env, item.actor)} · ${I18n.Date(item.capturedAt, "time")}`, {
                size: 10,
                color: "text-muted",
                truncate: true,
                noWrap: true,
              }),
            ],
          ),
          ui.button({
            key: `film-attach-${item.id}`,
            text: I18n.T("filmstrip.attachShort"),
            icon: "speech-bubble",
            variant: "ghost-muted",
            size: "small",
            onPress: () => {
              void env.state.attachFilmstripToChat(entry, item);
            },
          }),
        ],
      ),
    );
  }
  const header = ui.row(
    { key: "filmstrip-header", w: "full", align: "center", gap: 6, px: 10, py: 5 },
    [
      ui.icon("android-filmstrip", { size: 14, color: "icon-weak" }),
      ui.text(I18n.T("filmstrip.title"), { size: 12, weight: "semibold", color: "text-strong" }),
      ui.text(
        I18n.T("filmstrip.count", { count: entry.filmstripCount || items.length }),
        { size: 11, color: "text-muted", grow: 1, truncate: true, noWrap: true },
      ),
      ui.iconButton({
        key: `film-clear-${entry.sessionId}`,
        icon: "outline-trash",
        size: "small",
        variant: "ghost-muted",
        label: I18n.T("filmstrip.clear"),
        help: I18n.T("filmstrip.clear"),
        disabled: items.length === 0,
        onPress: () => {
          void clearFilmstripWithToast(env, entry);
        },
      }),
    ],
  );
  const body =
    ordered.length === 0
      ? ui.row({ key: "filmstrip-empty", w: "full", h: 76, center: true, px: 12 }, [
          ui.text(I18n.T("filmstrip.empty"), {
            size: 11,
            color: "text-muted",
            textAlign: "center",
            wrap: true,
          }),
        ])
      : ui.row(
          { key: "filmstrip-scroll", w: "full", gap: 8, px: 10, pb: 8, scrollX: true, align: "start" },
          cards,
        );
  return ui.frame(
    {
      key: "android-filmstrip-tray",
      direction: "col",
      w: "full",
      fill: "bg-weak",
      border: "border-weak",
      borderSides: [1, 0, 0, 0],
    },
    [header, body],
  );
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {{ width: number, height: number }} dims
 */
function buildScreenTab(env, entry, dims) {
  const children = [];
  const crashVisible = !!(entry.latestCrash && !entry.crashDismissed);
  if (crashVisible) children.push(buildCrashStrip(env, entry));
  const disp = env.state.displaySize(entry);
  const previewItem = env.state.selectedFilmstripEntry(entry);
  // Header (40) + tab bar (32) + nav dock (44), plus the crash strip when shown.
  const chromeH = 40 + 32 + 44 + (crashVisible ? 82 : 0);
  const paneH = Math.max(160, dims.height - chromeH);
  /** @type {any} */
  let stage;
  if (previewItem) {
    const layout = computeBezelLayout(
      dims.width,
      Math.max(140, paneH - 86),
      previewItem.width || disp.width,
      previewItem.height || disp.height,
      entry.filmstripOpen,
    );
    stage = buildPreviewStage(env, entry, previewItem, layout);
  } else if (entry.attached && entry.device) {
    // A booting emulator reports `offline` first; keep the boot overlay for it.
    stage =
      entry.booting || entry.device.state === "device"
        ? buildLiveStage(env, entry, dims, paneH)
        : buildDeviceStateStage(env, entry);
  } else if (entry.booting) {
    stage = buildBootingStage(env, entry);
  } else {
    stage = buildEmptyStage(env, entry, dims);
  }
  children.push(
    ui.box(
      {
        key: "android-stage",
        w: "full",
        grow: 1,
        minH: 0,
        center: true,
        fill: "bg-weak",
        clip: true,
      },
      [stage],
    ),
  );
  if (entry.filmstripOpen) children.push(buildFilmstripTray(env, entry, dims));
  return ui.col({ key: "android-screen-tab", w: "full", grow: 1, minH: 0 }, children);
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {any} apk
 * @param {number} nowMs
 */
function buildApkCard(env, entry, apk, nowMs) {
  const I18n = env.I18n;
  const relativePath = String(apk.relativePath || "");
  const fileName = relativePath ? relativePath.split("/").pop() || relativePath : "app.apk";
  const name = apk.label || fileName;
  const variant =
    apk.variant === "debug" || apk.variant === "release" || apk.variant === "profile"
      ? apk.variant
      : "unknown";
  const framework =
    apk.framework === "gradle" || apk.framework === "flutter" || apk.framework === "react-native"
      ? apk.framework
      : "unknown";
  /** @type {"neutral" | "accent" | "subtle" | "warning" | "danger" | "success"} */
  const variantBadge =
    variant === "release"
      ? "success"
      : variant === "profile"
        ? "warning"
        : variant === "debug"
          ? "accent"
          : "neutral";
  const installing = entry.installingPath === relativePath;
  const canInstall = deviceReady(entry) && !entry.installingPath && !entry.busy;
  const versionText = [
    apk.versionName ? I18n.T("apps.version", { version: apk.versionName }) : "",
    apk.versionCode ? `(${apk.versionCode})` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const metaParts = [
    I18n.T(`apps.framework.${framework === "react-native" ? "reactNative" : framework}`),
    formatSize(I18n, Number(apk.sizeBytes) || 0),
    formatAge(I18n, nowMs, Number(apk.mtimeMs) || 0),
  ].filter(Boolean);
  return ui.col(
    {
      key: `apk-${relativePath || fileName}`,
      w: "full",
      gap: 6,
      pad: 10,
      radius: 8,
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 0.5,
    },
    [
      ui.row({ w: "full", align: "center", gap: 8 }, [
        ui.icon("android-device", { size: 16, color: "icon-weak" }),
        ui.col({ grow: 1, shrink: true, minW: 0, gap: 1 }, [
          ui.text(name, { size: 13, weight: "medium", color: "text-strong", truncate: true, noWrap: true }),
          ui.text(
            [apk.packageName || "", versionText].filter(Boolean).join(" · ") || relativePath,
            { size: 11, color: "text-muted", truncate: true, noWrap: true },
          ),
        ]),
        ui.badge({
          key: `apk-variant-${relativePath}`,
          text: I18n.T(`apps.variant.${variant}`),
          variant: variantBadge,
          mono: true,
          standard: true,
        }),
      ]),
      ui.text(metaParts.join(" · "), { size: 11, color: "text-weaker", truncate: true, noWrap: true }),
      ui.row({ w: "full", align: "center", gap: 6 }, [
        ui.text(relativePath, {
          size: 10,
          mono: true,
          color: "text-faint",
          truncate: true,
          noWrap: true,
          grow: 1,
          shrink: true,
          minW: 0,
        }),
        ui.button({
          key: `apk-install-${relativePath}`,
          text: I18n.T("apps.install"),
          icon: "download",
          variant: "contrast",
          size: "small",
          loading: installing,
          disabled: !canInstall && !installing,
          onPress: () => {
            void installApkFromCard(env, entry, apk);
          },
        }),
      ]),
    ],
  );
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {{ width: number, height: number }} dims
 */
function buildAppsTab(env, entry, dims) {
  const I18n = env.I18n;
  const nowMs = env.System.Now();
  const children = [];
  children.push(
    ui.row({ key: "apps-header", w: "full", align: "center", gap: 6 }, [
      ui.icon("grid-plus", { size: 15, color: "icon-weak" }),
      ui.text(I18n.T("apps.title"), {
        size: 13,
        weight: "semibold",
        color: "text-strong",
        grow: 1,
        truncate: true,
        noWrap: true,
      }),
      entry.loadingApks ? ui.loader({ size: 12 }) : null,
      ui.iconButton({
        key: "apps-refresh",
        icon: "refresh",
        size: "small",
        variant: "ghost-muted",
        label: I18n.T("apps.refresh"),
        help: I18n.T("apps.refresh"),
        onPress: () => {
          void env.state.loadApks(entry);
        },
      }),
    ]),
  );
  if (entry.apks.length === 0) {
    children.push(
      ui.col(
        {
          key: "apps-empty",
          w: "full",
          gap: 8,
          pad: 12,
          radius: 8,
          fill: "surface-1",
          border: "border-weak",
          borderWidth: 0.5,
          center: true,
        },
        [
          ui.icon("archive", { size: 22, color: "icon-weaker" }),
          ui.text(entry.loadingApks ? I18n.T("common.loading") : I18n.T("apps.empty"), {
            size: 12,
            lineHeight: 18,
            color: "text-muted",
            textAlign: "center",
            wrap: true,
          }),
        ],
      ),
    );
  } else {
    for (const apk of entry.apks) children.push(buildApkCard(env, entry, apk, nowMs));
  }
  const canAct = deviceReady(entry);
  children.push(
    ui.col(
      {
        key: "apps-quick",
        w: "full",
        gap: 8,
        pad: 10,
        radius: 8,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 0.5,
      },
      [
        ui.text(I18n.T("apps.launchTitle"), { size: 12, weight: "semibold", color: "text-strong" }),
        ui.row({ w: "full", gap: 6, align: "center" }, [
          ui.field({
            key: "apps-package-field",
            editor: env.editors.package,
            placeholder: I18n.T("apps.packagePlaceholder"),
            size: "small",
            icon: "android-device",
            clearable: true,
            mono: true,
            grow: 1,
            minW: 0,
            onSubmit: () => {
              void launchPackageFromInput(env, entry);
            },
          }),
          ui.button({
            key: "apps-launch-btn",
            text: I18n.T("apps.launch"),
            icon: "android-play",
            variant: "neutral",
            size: "small",
            disabled: !canAct,
            onPress: () => {
              void launchPackageFromInput(env, entry);
            },
          }),
        ]),
        ui.row({ w: "full", gap: 6, align: "center" }, [
          ui.field({
            key: "apps-url-field",
            editor: env.editors.url,
            placeholder: I18n.T("apps.urlPlaceholder"),
            size: "small",
            icon: "link",
            clearable: true,
            grow: 1,
            minW: 0,
            onSubmit: () => {
              void openUrlFromInput(env, entry);
            },
          }),
          ui.button({
            key: "apps-open-btn",
            text: I18n.T("apps.openUrl"),
            icon: "link",
            variant: "neutral",
            size: "small",
            disabled: !canAct,
            onPress: () => {
              void openUrlFromInput(env, entry);
            },
          }),
        ]),
        !canAct
          ? ui.text(
              !entry.attached || !entry.device
                ? I18n.T("apps.attachHint")
                : entry.device.state === "unauthorized"
                  ? I18n.T("screen.unauthorized")
                  : I18n.T("screen.offline"),
              { size: 11, color: "text-muted", wrap: true },
            )
          : null,
      ],
    ),
  );
  return ui.col(
    { key: "android-apps-tab", w: "full", grow: 1, minH: 0, scrollY: true, px: 10, py: 10 },
    [ui.col({ w: "full", gap: 10 }, children)],
  );
}

/**
 * @param {any} env
 * @param {any} entry
 */
function buildCrashCard(env, entry) {
  const I18n = env.I18n;
  const crash = entry.latestCrash;
  if (!crash) return ui.col({});
  const rows = [];
  rows.push(
    ui.row({ w: "full", align: "center", gap: 6 }, [
      ui.icon("warning", { size: 15, color: "status-danger" }),
      ui.text(I18n.T("logs.crash.title"), {
        size: 12,
        weight: "semibold",
        color: "status-danger",
        grow: 1,
        truncate: true,
        noWrap: true,
      }),
      ui.text(I18n.Date(crash.detectedAt || env.System.Now(), "time"), {
        size: 11,
        color: "text-muted",
        noWrap: true,
      }),
    ]),
  );
  rows.push(
    ui.text(crash.exception || crash.summary || "", {
      size: 12,
      weight: "medium",
      color: "text-strong",
      wrap: true,
      maxLines: 3,
    }),
  );
  if (crash.processName || crash.packageName) {
    rows.push(
      ui.text(
        I18n.T("logs.crash.processLine", {
          process: crash.processName || crash.packageName || "",
        }),
        { size: 11, color: "text-muted", truncate: true, noWrap: true },
      ),
    );
  }
  if (crash.stackTrace) {
    rows.push(
      ui.col(
        {
          key: "crash-stack",
          w: "full",
          maxH: 96,
          scrollY: true,
          pad: 6,
          radius: 4,
          fill: "bg-weak",
        },
        [
          ui.text(crash.stackTrace, {
            size: 10,
            lineHeight: 14,
            mono: true,
            color: "text-muted",
            wrap: true,
            selectable: true,
          }),
        ],
      ),
    );
  }
  rows.push(
    ui.row({ w: "full", gap: 6, wrap: true, align: "center" }, [
      ui.button({
        key: `logs-crash-send-${entry.sessionId}`,
        text: I18n.T("logs.crash.send"),
        icon: "speech-bubble",
        variant: "danger",
        size: "small",
        onPress: () => {
          void env.state.sendCrashToChat(entry);
        },
      }),
      entry.crashDismissed
        ? null
        : ui.button({
            key: `logs-crash-dismiss-${entry.sessionId}`,
            text: I18n.T("screen.crash.dismiss"),
            variant: "ghost-muted",
            size: "small",
            onPress: () => env.state.dismissCrash(entry),
          }),
    ]),
  );
  return ui.col(
    {
      key: "logs-crash-card",
      w: "full",
      gap: 6,
      pad: 10,
      radius: 8,
      fill: "status-danger-bg",
      border: "border-weak",
      borderWidth: 0.5,
    },
    rows,
  );
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {{ width: number, height: number }} dims
 */
function buildLogsTab(env, entry, dims) {
  const I18n = env.I18n;
  const children = [];
  if (entry.latestCrash) children.push(buildCrashCard(env, entry));
  /** @type {UiSegmentedItem[]} */
  const levelItems = [
    { id: "all", icon: "outline-console", label: I18n.T("logs.level.all") },
    { id: "error", icon: "warning", label: I18n.T("logs.level.error") },
    { id: "warn", icon: "info", label: I18n.T("logs.level.warn") },
    { id: "info", icon: "info", label: I18n.T("logs.level.info") },
  ];
  const ready = deviceReady(entry);
  const logs = filteredLogs(env, entry);
  const hasLogs = logs.length > 0;
  children.push(
    ui.row(
      { key: "logs-toolbar-1", w: "full", gap: 6, align: "center", wrap: true },
      [
        ui.segmented({
          key: "logs-level",
          items: levelItems,
          value: entry.logLevel,
          showLabels: true,
          onChange: (event) => {
            if (event.value) env.state.setLogLevel(entry, event.value);
          },
        }),
        ui.pill({
          key: "logs-crashes",
          text: I18n.T("logs.crashesOnly"),
          icon: "warning",
          pressed: entry.crashOnly === true,
          tone: entry.crashOnly ? "danger" : undefined,
          onPress: () => env.state.setCrashOnly(entry, !entry.crashOnly),
        }),
      ],
    ),
  );
  children.push(
    ui.row(
      { key: "logs-toolbar-2", w: "full", gap: 4, align: "center", wrap: true },
      [
        ui.field({
          key: "logs-filter",
          editor: env.editors.logFilter,
          placeholder: I18n.T("logs.filterPlaceholder"),
          size: "small",
          icon: "magnifying-glass",
          clearable: true,
          grow: 1,
          minW: 120,
        }),
        ui.iconButton({
          key: "logs-refresh",
          icon: "refresh",
          size: "small",
          variant: "ghost-muted",
          label: I18n.T("common.refresh"),
          help: I18n.T("common.refresh"),
          disabled: !ready || entry.loadingLogs === true,
          onPress: () => {
            void env.state.loadLogcat(entry);
          },
        }),
        ui.iconButton({
          key: "logs-copy",
          icon: "copy",
          size: "small",
          variant: "ghost-muted",
          label: I18n.T("logs.copy"),
          help: I18n.T("logs.copy"),
          disabled: !hasLogs,
          onPress: () => copyLogs(env, entry),
        }),
        ui.iconButton({
          key: "logs-clear",
          icon: "outline-trash",
          size: "small",
          variant: "ghost-muted",
          label: I18n.T("logs.clear"),
          help: I18n.T("logs.clear"),
          disabled: !ready,
          onPress: () => {
            void clearLogsWithToast(env, entry);
          },
        }),
        ui.button({
          key: "logs-send",
          text: I18n.T("logs.sendToChat"),
          icon: "speech-bubble",
          variant: "neutral",
          size: "small",
          disabled: !hasLogs,
          onPress: () => {
            void env.state.sendLogsToChat(entry, filteredLogs(env, entry, entry.logs.length));
          },
        }),
      ],
    ),
  );
  const rows = logs.map((item) =>
    ui.text(
      `${item.timestamp || ""} ${item.level || "I"} ${item.tag || ""}: ${item.message || ""}`.trim(),
      {
        key: `log-${item.id}`,
        size: 11,
        lineHeight: 16,
        mono: true,
        color: logLevelColor(item.level),
        wrap: true,
        selectable: true,
        w: "full",
      },
    ),
  );
  children.push(
    ui.col(
      {
        key: "logs-viewer",
        w: "full",
        grow: 1,
        minH: 0,
        scrollY: true,
        stickBottom: true,
        fill: "bg-weak",
        radius: 6,
        border: "border-weak",
        borderWidth: 0.5,
        px: 8,
        py: 6,
      },
      rows.length > 0
        ? rows
        : [
            ui.text(entry.loadingLogs ? I18n.T("common.loading") : I18n.T("logs.empty"), {
              size: 11,
              color: "text-muted",
              textAlign: "center",
              wrap: true,
            }),
          ],
    ),
  );
  return ui.col({ key: "android-logs-tab", w: "full", grow: 1, minH: 0, gap: 8, px: 10, py: 10 }, children);
}

/**
 * @param {any} env
 * @param {any} entry
 */
function buildFormFactorSection(env, entry) {
  const I18n = env.I18n;
  const ready = deviceReady(entry);
  const rows = [];
  rows.push(
    ui.text(I18n.T("devices.formFactors.description"), {
      size: 11,
      lineHeight: 16,
      color: "text-muted",
      wrap: true,
    }),
  );
  for (const preset of FORM_FACTOR_PRESETS) {
    const active = entry.activeFormFactor === preset.id;
    const dimsText = preset.width
      ? I18n.T("devices.formFactors.dims", {
          width: preset.width,
          height: preset.height,
          density: preset.density || 0,
        })
      : I18n.T(preset.descKey);
    rows.push(
      ui.row(
        {
          key: `ff-${preset.id}`,
          w: "full",
          role: "button",
          focusable: true,
          label: I18n.T(preset.nameKey),
          align: "center",
          gap: 8,
          px: 8,
          py: 6,
          radius: 5,
          fill: active ? "surface-selected" : undefined,
          hover: "surface-hover",
          press: "surface-press",
          hoverTransition: "instant",
          disabled: !ready,
          opacity: ready ? undefined : 0.5,
          onPress: () => {
            void applyFormFactorWithToast(env, entry, preset.id);
          },
        },
        [
          ui.col({ grow: 1, shrink: true, minW: 0, gap: 1 }, [
            ui.text(I18n.T(preset.nameKey), {
              size: 12,
              weight: "medium",
              color: "text-base",
              truncate: true,
              noWrap: true,
            }),
            ui.text(dimsText, { size: 11, color: "text-muted", truncate: true, noWrap: true }),
          ]),
          active ? ui.icon("check", { size: 14, color: "icon-base" }) : null,
        ],
      ),
    );
  }
  rows.push(
    ui.row(
      {
        key: "ff-custom",
        w: "full",
        role: "button",
        focusable: true,
        label: I18n.T("devices.formFactors.custom"),
        align: "center",
        gap: 8,
        px: 8,
        py: 6,
        radius: 5,
        hover: "surface-hover",
        press: "surface-press",
        hoverTransition: "instant",
        disabled: !ready,
        opacity: ready ? undefined : 0.5,
        onPress: () => openCustomFormFactorDialog(env, entry),
      },
      [
        ui.icon("outline-sliders", { size: 14, color: "icon-weak" }),
        ui.text(I18n.T("devices.formFactors.custom"), {
          size: 12,
          weight: "medium",
          color: "text-base",
          grow: 1,
          truncate: true,
          noWrap: true,
        }),
        entry.activeFormFactor === "custom" ? ui.icon("check", { size: 14, color: "icon-base" }) : null,
      ],
    ),
  );
  return ui.collapsible(
    {
      key: "ff-section",
      title: I18n.T("devices.formFactors.title"),
      icon: "android-fold",
      open: entry.formFactorOpen !== false,
      onToggle: (event) => {
        entry.formFactorOpen = event.open !== false;
        entry.uiVersion += 1;
        env.redraw();
      },
    },
    rows,
  );
}

/**
 * @param {any} env
 * @param {any} entry
 */
function buildAvdSection(env, entry) {
  const I18n = env.I18n;
  const avds = mergeAvds(env, entry);
  const rows = [];
  if (avds.length === 0) {
    rows.push(
      ui.text(I18n.T("devices.avds.empty"), {
        size: 11,
        lineHeight: 16,
        color: "text-muted",
        wrap: true,
      }),
    );
  }
  for (const avd of avds) {
    const st = avd.state === "running" || avd.state === "booting" ? avd.state : "stopped";
    /** @type {"status-success" | "status-warning" | "text-faint"} */
    const dotColor = st === "running" ? "status-success" : st === "booting" ? "status-warning" : "text-faint";
    const subtitle = [
      avd.apiLevel ? I18n.T("devices.avds.api", { api: avd.apiLevel }) : "",
      avd.abi || "",
      I18n.T(`devices.avds.state.${st}`),
    ]
      .filter(Boolean)
      .join(" · ");
    rows.push(
      ui.col(
        {
          key: `avd-${avd.name}`,
          w: "full",
          gap: 4,
          pad: 8,
          radius: 6,
          fill: "surface-1",
          border: "border-weak",
          borderWidth: 0.5,
        },
        [
          ui.row({ w: "full", align: "center", gap: 8 }, [
            ui.box({ w: 8, h: 8, radius: 4, fill: dotColor }),
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 1 }, [
              ui.text(avd.name, {
                size: 12,
                weight: "medium",
                color: "text-strong",
                truncate: true,
                noWrap: true,
              }),
              ui.text(subtitle, { size: 11, color: "text-muted", truncate: true, noWrap: true }),
            ]),
          ]),
          ui.row({ w: "full", gap: 2, align: "center", wrap: true }, [
            st !== "running"
              ? ui.iconButton({
                  key: `avd-start-${avd.name}`,
                  icon: "android-play",
                  size: "small",
                  variant: "ghost-muted",
                  label: I18n.T("devices.avds.start"),
                  help: I18n.T("devices.avds.start"),
                  onPress: () => {
                    void startAvdFromList(env, entry, avd);
                  },
                })
              : null,
            st === "running"
              ? ui.iconButton({
                  key: `avd-stop-${avd.name}`,
                  icon: "stop",
                  size: "small",
                  variant: "ghost-muted",
                  label: I18n.T("devices.avds.stop"),
                  help: I18n.T("devices.avds.stop"),
                  onPress: () => {
                    void stopAvdFromList(env, entry, avd);
                  },
                })
              : null,
            st === "running"
              ? ui.iconButton({
                  key: `avd-restart-${avd.name}`,
                  icon: "outline-rotate-clockwise",
                  size: "small",
                  variant: "ghost-muted",
                  label: I18n.T("devices.avds.restart"),
                  help: I18n.T("devices.avds.restart"),
                  onPress: () => {
                    void restartAvdFromList(env, entry, avd);
                  },
                })
              : null,
            ui.iconButton({
              key: `avd-snapshots-${avd.name}`,
              icon: "archive",
              size: "small",
              variant: "ghost-muted",
              label: I18n.T("devices.avds.snapshots"),
              help: I18n.T("devices.avds.snapshots"),
              onPress: () => openSnapshotsDialog(env, entry, avd.name),
            }),
            ui.iconButton({
              key: `avd-wipe-${avd.name}`,
              icon: "outline-trash",
              size: "small",
              variant: "ghost-muted",
              label: I18n.T("devices.avds.wipe"),
              help: I18n.T("devices.avds.wipe"),
              onPress: () => {
                void wipeAvdFromList(env, entry, avd);
              },
            }),
          ]),
        ],
      ),
    );
  }
  return ui.collapsible(
    {
      key: "avds-section",
      title: I18n.T("devices.avds.title"),
      icon: "android-device",
      badge: String(avds.length),
      open: entry.avdsOpen !== false,
      onToggle: (event) => {
        entry.avdsOpen = event.open !== false;
        entry.uiVersion += 1;
        env.redraw();
      },
    },
    rows,
  );
}

/**
 * @param {any} env
 * @param {any} entry
 */
function buildWirelessSection(env, entry) {
  const I18n = env.I18n;
  const rows = [
    ui.text(I18n.T("devices.wireless.help"), {
      size: 11,
      lineHeight: 16,
      color: "text-muted",
      wrap: true,
    }),
    ui.field({
      key: "wireless-address-field",
      editor: env.editors.wirelessAddress,
      placeholder: I18n.T("devices.wireless.addressPlaceholder"),
      size: "small",
      icon: "link",
      clearable: true,
      mono: true,
    }),
    ui.row({ w: "full", gap: 6, align: "center" }, [
      ui.field({
        key: "wireless-code-field",
        editor: env.editors.wirelessCode,
        placeholder: I18n.T("devices.wireless.codePlaceholder"),
        size: "small",
        mono: true,
        grow: 1,
        minW: 0,
      }),
      ui.button({
        key: "wireless-pair",
        text: I18n.T("devices.wireless.pair"),
        icon: "outline-pair",
        variant: "neutral",
        size: "small",
        onPress: () => {
          void wirelessAction(env, entry, "pair");
        },
      }),
    ]),
    ui.row({ w: "full", gap: 6, wrap: true }, [
      ui.button({
        key: "wireless-connect",
        text: I18n.T("devices.wireless.connect"),
        icon: "link",
        variant: "contrast",
        size: "small",
        onPress: () => {
          void wirelessAction(env, entry, "connect");
        },
      }),
      ui.button({
        key: "wireless-discover",
        text: I18n.T("devices.wireless.discover"),
        icon: "magnifying-glass",
        variant: "neutral",
        size: "small",
        onPress: () => {
          void wirelessAction(env, entry, "discover");
        },
      }),
    ]),
  ];
  return ui.collapsible(
    {
      key: "wireless-section",
      title: I18n.T("devices.wireless.title"),
      icon: "link",
      open: entry.wirelessOpen !== false,
      onToggle: (event) => {
        entry.wirelessOpen = event.open !== false;
        entry.uiVersion += 1;
        env.redraw();
      },
    },
    rows,
  );
}

/**
 * @param {any} env
 * @param {any} entry
 * @returns {string}
 */
function streamSummary(env, entry) {
  const I18n = env.I18n;
  const parts = [];
  if (entry.modeLabel) parts.push(entry.modeLabel);
  if (entry.codec) parts.push(entry.codec);
  if (entry.fps > 0) parts.push(I18n.T("screen.stats.fps", { fps: entry.fps }));
  return parts.length > 0 ? parts.join(" · ") : I18n.T("devices.connection.streamIdle");
}

/**
 * @param {any} env
 * @param {any} entry
 */
function buildConnectionSection(env, entry) {
  const I18n = env.I18n;
  const local = env.isLocalServer();
  const adb = env.localAdb;
  const tools = adb ? adb.tools() : null;
  const bridge = adb ? adb.bridgeStatus() : null;
  const devices = allDevices(env, entry);
  const avds = mergeAvds(env, entry);
  /** @type {any[]} */
  const rows = [];
  /**
   * @param {string} key
   * @param {string} label
   * @param {string} value
   * @param {"status-success" | "status-warning" | "text-base" | "text-muted"} [color]
   */
  const addRow = (key, label, value, color) => {
    rows.push(
      ui.row(
        { key: `conn-${key}`, w: "full", align: "center", justify: "between", gap: 8, px: 10, py: 6 },
        [
          ui.text(label, { size: 12, color: "text-muted", shrink: true }),
          ui.text(value, {
            size: 12,
            color: color || "text-base",
            truncate: true,
            noWrap: true,
            shrink: true,
            minW: 0,
            textAlign: "end",
          }),
        ],
      ),
    );
  };
  addRow(
    "server",
    I18n.T("devices.connection.server"),
    local ? I18n.T("devices.connection.local") : I18n.T("devices.connection.remote"),
  );
  addRow(
    "adb",
    I18n.T("devices.connection.localAdb"),
    tools && tools.adb.runnable
      ? I18n.T("devices.connection.available")
      : I18n.T("devices.connection.unavailable"),
    tools && tools.adb.runnable ? "status-success" : "status-warning",
  );
  if (tools && tools.adb.runnable && tools.adb.path) {
    addRow("adbPath", I18n.T("devices.connection.adbPath"), tools.adb.path);
  }
  if (!local && bridge) {
    addRow(
      "bridge",
      I18n.T("devices.connection.bridge"),
      bridge.registered
        ? I18n.T("devices.connection.bridgeActive")
        : bridge.running
          ? I18n.T("devices.connection.bridgeConnecting")
          : I18n.T("devices.connection.bridgeIdle"),
      bridge.registered ? "status-success" : bridge.error ? "status-warning" : "text-muted",
    );
  }
  addRow("stream", I18n.T("devices.connection.stream"), streamSummary(env, entry));
  addRow("devices", I18n.T("devices.connection.devices"), String(devices.length));
  addRow("avds", I18n.T("devices.connection.avds"), String(avds.length));

  /** @type {any[]} */
  const cardChildren = [];
  for (let i = 0; i < rows.length; i += 1) {
    if (i > 0) {
      cardChildren.push(ui.divider({ key: `conn-div-${i}`, color: "border-weak" }));
    }
    cardChildren.push(rows[i]);
  }
  cardChildren.push(
    ui.row({ w: "full", gap: 6, wrap: true, px: 10, py: 8 }, [
      ui.button({
        key: "conn-settings",
        text: I18n.T("menu.settings"),
        icon: "settings-gear",
        variant: "neutral",
        size: "small",
        onPress: () => env.Layout.OpenSettings("android-panel"),
      }),
      ui.button({
        key: "conn-refresh-tools",
        text: I18n.T("devices.connection.refreshTools"),
        icon: "refresh",
        variant: "ghost-muted",
        size: "small",
        onPress: () => {
          if (env.localAdb) void env.localAdb.refreshTools(true);
          void refreshNow(env, entry);
        },
      }),
    ]),
  );
  return ui.col(
    {
      key: "conn-card",
      w: "full",
      gap: 0,
      radius: 8,
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 0.5,
    },
    [
      ui.row({ w: "full", align: "center", gap: 6, px: 10, py: 8 }, [
        ui.icon("server", { size: 14, color: "icon-weak" }),
        ui.text(I18n.T("devices.connection.title"), {
          size: 12,
          weight: "semibold",
          color: "text-strong",
        }),
      ]),
      ui.divider({ key: "conn-head-div", color: "border-weak" }),
      ...cardChildren,
    ],
  );
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {{ width: number, height: number }} dims
 */
function buildDevicesTab(env, entry, dims) {
  return ui.col(
    { key: "android-devices-tab", w: "full", grow: 1, minH: 0, scrollY: true, px: 10, py: 10 },
    [
      ui.col({ w: "full", gap: 10 }, [
        buildFormFactorSection(env, entry),
        buildAvdSection(env, entry),
        buildWirelessSection(env, entry),
        buildConnectionSection(env, entry),
      ]),
    ],
  );
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {{ width: number, height: number }} dims
 */
function buildNavDock(env, entry, dims) {
  const I18n = env.I18n;
  const canAct = canInteract(entry);
  /** @param {string} key */
  const sendKey = (key) => {
    void sendHuman(env, entry, "key", { key });
  };
  const stats = statsText(env, entry);
  /** @type {any[]} */
  const children = [
    ui.iconButton({
      key: "dock-back",
      icon: "android-back",
      size: "small",
      variant: "ghost-muted",
      label: I18n.T("nav.back"),
      help: I18n.T("nav.back"),
      disabled: !canAct,
      onPress: () => sendKey("back"),
    }),
    ui.iconButton({
      key: "dock-home",
      icon: "android-home",
      size: "small",
      variant: "ghost-muted",
      label: I18n.T("nav.home"),
      help: I18n.T("nav.home"),
      disabled: !canAct,
      onPress: () => sendKey("home"),
    }),
    ui.iconButton({
      key: "dock-recents",
      icon: "android-recents",
      size: "small",
      variant: "ghost-muted",
      label: I18n.T("nav.recents"),
      help: I18n.T("nav.recents"),
      disabled: !canAct,
      onPress: () => sendKey("recents"),
    }),
    ui.divider({ key: "dock-div-1", vertical: true, h: 20, mx: 3, color: "border-weak" }),
    ui.iconButton({
      key: "dock-rotate",
      icon: "outline-rotate-clockwise",
      size: "small",
      variant: "ghost-muted",
      label: I18n.T("nav.rotate"),
      help: I18n.T("nav.rotate"),
      disabled: !canAct,
      onPress: () => {
        void sendHuman(env, entry, "rotate", { direction: "right" });
      },
    }),
    ui.iconButton({
      key: "dock-power",
      icon: "android-power",
      size: "small",
      variant: "ghost-muted",
      label: I18n.T("nav.power"),
      help: I18n.T("nav.power"),
      disabled: !canAct,
      onPress: () => sendKey("power"),
    }),
    ui.iconButton({
      key: "dock-screenshot",
      icon: "outline-photo",
      size: "small",
      variant: "ghost-muted",
      label: I18n.T("nav.screenshot"),
      help: I18n.T("nav.screenshot"),
      disabled: !canAct,
      onPress: () => {
        void env.state.sendScreenshotToChat(entry);
      },
    }),
    ui.spacer({ grow: 1 }),
  ];
  if (stats) {
    children.push(
      ui.text(stats, {
        key: "dock-stats",
        size: 10,
        lineHeight: 14,
        mono: true,
        tabular: true,
        color: "text-faint",
        noWrap: true,
        truncate: true,
        shrink: true,
      }),
    );
  }
  return ui.frame(
    {
      key: "android-dock",
      direction: "row",
      w: "full",
      h: 44,
      px: 8,
      gap: 1,
      align: "center",
      fill: "bg-strong",
      border: "border-weak",
      borderSides: [1, 0, 0, 0],
      focusGroup: true,
    },
    children,
  );
}

/**
 * @param {any} env
 * @param {View} view
 * @param {PanelProps} props
 * @param {any} entry
 * @param {{ width: number, height: number, placement: string, visible: boolean }} dims
 */
function buildPanel(env, view, props, entry, dims) {
  void view;
  void props;
  // Header, tabs and dock render outside the guard so a failing tab can always be left.
  /** @type {any} */
  let body;
  try {
    body =
      entry.mode === "apps"
        ? buildAppsTab(env, entry, dims)
        : entry.mode === "logs"
          ? buildLogsTab(env, entry, dims)
          : entry.mode === "devices"
            ? buildDevicesTab(env, entry, dims)
            : buildScreenTab(env, entry, dims);
  } catch (err) {
    body = buildTabErrorCard(env, entry, err);
  }
  return ui.frame(
    {
      key: "android-panel-root",
      direction: "col",
      w: "full",
      h: "full",
      fill: "bg-base",
    },
    [buildHeader(env, entry, dims), buildTabs(env, entry), body, buildNavDock(env, entry, dims)],
  );
}

/**
 * Shown in place of a tab whose render threw, with a way back to the live screen.
 * @param {any} env
 * @param {any} entry
 * @param {unknown} err
 */
function buildTabErrorCard(env, entry, err) {
  const I18n = env.I18n;
  const message = errorMessage(err);
  return ui.col(
    {
      key: "android-tab-error",
      w: "full",
      grow: 1,
      minH: 0,
      center: true,
      gap: 10,
      pad: 16,
      role: "alert",
    },
    [
      ui.icon("warning", { size: 28, color: "status-danger" }),
      ui.text(I18n.T("panel.tabError"), {
        size: 13,
        weight: "semibold",
        color: "text-strong",
        textAlign: "center",
        wrap: true,
      }),
      message
        ? ui.text(message, {
            size: 11,
            lineHeight: 16,
            mono: true,
            color: "text-muted",
            textAlign: "center",
            wrap: true,
            maxLines: 4,
            selectable: true,
          })
        : null,
      ui.row({ gap: 6, wrap: true, justify: "center", align: "center" }, [
        ui.button({
          key: "tab-error-back",
          text: I18n.T("panel.backToScreen"),
          icon: "monitor",
          variant: "contrast",
          size: "small",
          onPress: () => {
            env.state.selectFilmstrip(entry, null);
            env.state.setMode(entry.sessionId, "screen");
            entry.uiVersion += 1;
            env.redraw();
          },
        }),
        ui.button({
          key: "tab-error-retry",
          text: I18n.T("common.retry"),
          icon: "refresh",
          variant: "neutral",
          size: "small",
          onPress: () => {
            entry.uiVersion += 1;
            env.redraw();
            void env.state.activateEntry(entry);
          },
        }),
      ]),
    ],
  );
}

/**
 * @param {any} env
 * @param {View} view
 * @param {PanelProps} props
 */
function renderPanel(env, view, props) {
  const sid = props.sessionId;
  const entry = env.state.ensureSession(sid);
  env.state.setDirectory(sid, props.directory || "");
  const locale = env.I18n.Locale().id;
  const dark = view.dark ? "d" : "l";
  const width = typeof props.width === "number" ? Math.round(props.width) : 0;
  const height = typeof props.height === "number" ? Math.round(props.height) : 0;
  const placement = props.placement || "side";
  const compact = props.compact === true ? "c" : "";
  let panelState = "visible";
  try {
    panelState = env.Layout.PanelState("main", sid);
  } catch {
    panelState = "visible";
  }
  const visible =
    props.active === true && (placement === "mobile" || panelState === "visible");
  env.state.setEntryActive(sid, visible);
  const imageKey = collectImageStatusKey(env, entry);
  // Fetching and decoding run after this render, two images at a time.
  if (visible) env.state.requestFilmstripImages(entry, visibleFilmstripIds(entry, width));
  const version = [
    env.changed.Version(),
    entry.uiVersion,
    entry.statsVersion,
    entry.active ? 1 : 0,
    locale,
    dark,
    width,
    height,
    placement,
    compact,
    visible ? 1 : 0,
    env.settingsStore.Version(),
    env.localAdb ? env.localAdb.version() : 0,
    env.editors.package.Version(),
    env.editors.url.Version(),
    env.editors.logFilter.Version(),
    env.editors.wirelessAddress.Version(),
    env.editors.wirelessCode.Version(),
    imageKey,
  ].join("|");
  return view.Memo(`android-panel-${sid}`, version, () =>
    buildPanel(env, view, props, entry, { width, height, placement, visible }),
  );
}

/**
 * @param {any} env
 * @param {string} key
 * @param {string} text
 */
function pickerHeading(env, key, text) {
  return ui.text(text, {
    key,
    size: 11,
    weight: "semibold",
    lineHeight: 16,
    color: "text-weaker",
    w: "full",
    px: 8,
    pt: 6,
    pb: 2,
  });
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {any} device
 */
function pickerDeviceRow(env, entry, device) {
  const I18n = env.I18n;
  const attached = !!(entry.attached && entry.device && entry.device.id === device.id);
  const busyOther = !!(device.ownedBy && device.ownedBy.sessionID && device.ownedBy.sessionID !== entry.sessionId);
  const protectedBlocked = device.protected === true && device.agentPolicy === "blocked";
  const disabled = (!device.attachable && !attached) || busyOther || (protectedBlocked && !attached);
  const badge = badgeForDevice(env, device);
  const subtitle = [
    device.serial || "",
    deviceStateLabel(env, device),
    busyOther ? I18n.T("picker.busy") : "",
    device.protected ? I18n.T("picker.protected") : "",
  ]
    .filter(Boolean)
    .join(" · ");
  /** @type {"status-success" | "status-danger" | "text-faint"} */
  const dot =
    device.state === "device"
      ? "status-success"
      : device.state === "unauthorized" || device.state === "offline"
        ? "status-danger"
        : "text-faint";
  return ui.row(
    {
      key: `picker-device-${device.id}`,
      w: "full",
      role: "button",
      focusable: true,
      label: device.name || device.serial || I18n.T("picker.device"),
      align: "center",
      gap: 8,
      px: 8,
      py: 5,
      radius: 4,
      hover: "surface-hover",
      press: "surface-press",
      hoverTransition: "instant",
      disabled,
      opacity: disabled ? 0.55 : undefined,
      onPress: disabled
        ? undefined
        : () => {
            void pickDevice(env, entry, device);
          },
    },
    [
      ui.box({ w: 8, h: 8, radius: 4, fill: dot }),
      ui.col({ grow: 1, shrink: true, minW: 0, gap: 1 }, [
        ui.text(device.name || device.serial || "", {
          size: 13,
          color: "text-base",
          truncate: true,
          noWrap: true,
        }),
        ui.text(subtitle, { size: 11, color: "text-weaker", truncate: true, noWrap: true }),
      ]),
      badge
        ? ui.badge({
            key: `picker-badge-${device.id}`,
            text: badge.text,
            variant: badge.variant,
            mono: true,
            standard: true,
          })
        : null,
      attached ? ui.icon("check", { size: 14, color: "icon-base" }) : null,
    ],
  );
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {any} avd
 */
function pickerAvdRow(env, entry, avd) {
  const I18n = env.I18n;
  const subtitle = [
    avd.apiLevel ? I18n.T("devices.avds.api", { api: avd.apiLevel }) : "",
    avd.abi || "",
    I18n.T("devices.avds.state.stopped"),
  ]
    .filter(Boolean)
    .join(" · ");
  return ui.row(
    {
      key: `picker-avd-${avd.name}`,
      w: "full",
      role: "button",
      focusable: true,
      label: I18n.T("picker.startAvdNamed", { name: avd.name }),
      align: "center",
      gap: 8,
      px: 8,
      py: 5,
      radius: 4,
      hover: "surface-hover",
      press: "surface-press",
      hoverTransition: "instant",
      onPress: () => {
        void pickAvd(env, entry, avd);
      },
    },
    [
      ui.icon("android-play", { size: 14, color: "icon-weak" }),
      ui.col({ grow: 1, shrink: true, minW: 0, gap: 1 }, [
        ui.text(avd.name, { size: 13, color: "text-base", truncate: true, noWrap: true }),
        ui.text(subtitle, { size: 11, color: "text-weaker", truncate: true, noWrap: true }),
      ]),
      ui.icon("chevron-right", { size: 12, color: "icon-weak" }),
    ],
  );
}

/**
 * @param {any} env
 * @param {any} entry
 * @param {string} key
 * @param {string} icon
 * @param {string} label
 * @param {() => void} onPress
 * @param {{ disabled?: boolean }} [opts]
 */
function pickerActionRow(env, entry, key, icon, label, onPress, opts) {
  const disabled = !!(opts && opts.disabled);
  return ui.row(
    {
      key,
      w: "full",
      role: "button",
      focusable: true,
      label,
      align: "center",
      gap: 8,
      px: 8,
      py: 5,
      radius: 4,
      hover: "surface-hover",
      press: "surface-press",
      hoverTransition: "instant",
      disabled,
      opacity: disabled ? 0.55 : undefined,
      onPress: disabled ? undefined : onPress,
    },
    [
      ui.icon(icon, { size: 14, color: "icon-weak" }),
      ui.text(label, { size: 13, color: "text-base", truncate: true, noWrap: true, grow: 1, shrink: true, minW: 0 }),
    ],
  );
}

/**
 * @param {any} env
 * @param {any} entry
 */
function buildDevicePicker(env, entry) {
  const I18n = env.I18n;
  const bridgeId = env.localAdb ? env.localAdb.bridgeId() : "";
  /** @type {any[]} */
  const local = env.localAdb ? env.localAdb.cachedDevices() : [];
  const localSerials = new Set(local.map((/** @type {any} */ d) => d.serial));
  /** @type {any[]} */
  const serverDevices = entry.devices.filter(
    (/** @type {any} */ d) =>
      !(d.source === "desktop" && (localSerials.has(d.serial) || (d.key && d.key.hostId === bridgeId))),
  );
  // A server on this computer lists the same devices again: keep its entries only.
  const serverSerials = env.isLocalServer()
    ? new Set(serverDevices.map((/** @type {any} */ d) => d.serial))
    : null;
  /** @type {any[]} */
  const thisComputer = (
    local.length > 0
      ? local
      : entry.devices.filter(
          (/** @type {any} */ d) => d.source === "desktop" && d.key && d.key.hostId === bridgeId,
        )
  ).filter((/** @type {any} */ d) => !(serverSerials && serverSerials.has(d.serial)));
  const stoppedAvds = mergeAvds(env, entry).filter((a) => a.state === "stopped");
  const children = [];
  if (serverDevices.length > 0) {
    children.push(pickerHeading(env, "picker-head-server", I18n.T("picker.serverDevices")));
    for (const device of serverDevices) children.push(pickerDeviceRow(env, entry, device));
  }
  if (thisComputer.length > 0) {
    children.push(pickerHeading(env, "picker-head-desktop", I18n.T("picker.desktopDevices")));
    for (const device of thisComputer) children.push(pickerDeviceRow(env, entry, device));
  }
  if (stoppedAvds.length > 0) {
    children.push(pickerHeading(env, "picker-head-avds", I18n.T("picker.avds")));
    for (const avd of stoppedAvds) children.push(pickerAvdRow(env, entry, avd));
  }
  if (children.length === 0) {
    children.push(
      ui.text(
        entry.loadingDevices ? I18n.T("common.loading") : I18n.T("picker.empty"),
        {
          key: "picker-empty",
          w: "full",
          px: 8,
          py: 10,
          size: 12,
          lineHeight: 18,
          color: "text-muted",
          wrap: true,
        },
      ),
    );
  }
  children.push(ui.divider({ key: "picker-divider", color: "border-weak", my: 4 }));
  children.push(
    pickerActionRow(env, entry, "picker-wireless", "link", I18n.T("picker.wireless"), () => {
      env.Popover.Close();
      openWirelessDialog(env, entry);
    }),
  );
  children.push(
    pickerActionRow(env, entry, "picker-manage", "android-device", I18n.T("picker.manage"), () => {
      env.Popover.Close();
      env.state.setMode(entry.sessionId, "devices");
    }),
  );
  children.push(
    pickerActionRow(env, entry, "picker-refresh", "refresh", I18n.T("picker.refresh"), () => {
      if (env.localAdb) void env.localAdb.refresh(true);
      void env.state.refreshDevices(entry.sessionId, true);
    }),
  );
  children.push(
    pickerActionRow(env, entry, "picker-settings", "settings-gear", I18n.T("menu.settings"), () => {
      env.Popover.Close();
      env.Layout.OpenSettings("android-panel");
    }),
  );
  if (entry.attached && entry.device) {
    children.push(
      pickerActionRow(
        env,
        entry,
        "picker-detach",
        "close",
        I18n.T("picker.detachNamed", { name: entry.device.name }),
        () => {
          void pickDevice(env, entry, entry.device);
        },
        { disabled: !!entry.busy },
      ),
    );
  }
  return ui.frame(
    {
      key: "android-device-picker",
      direction: "col",
      w: 316,
      pad: 6,
      gap: 2,
      radius: 8,
      fill: "surface-1",
      shadow: "floating",
      border: "border-weak",
      borderWidth: 0.5,
      maxH: 460,
      scrollY: true,
      focusGroup: true,
      focusReturn: `android-picker-${entry.sessionId}`,
    },
    children,
  );
}

/**
 * @param {any} env
 * @param {View} view
 * @param {PopoverProps} props
 */
function renderDevicePicker(env, view, props) {
  const data = props && props.data ? props.data : {};
  const sessionId = typeof data.sessionId === "string" ? data.sessionId : "";
  const entry = env.state.ensureSession(sessionId);
  const version = [
    env.changed.Version(),
    env.I18n.Locale().id,
    view.dark ? "d" : "l",
    entry.uiVersion,
    entry.devices.length,
    entry.avds.length,
    entry.attached ? 1 : 0,
    env.localAdb ? env.localAdb.version() : 0,
  ].join("|");
  return view.Memo(`android-device-picker-${sessionId}`, version, () =>
    buildDevicePicker(env, entry),
  );
}

/**
 * @param {any} env
 * @param {PanelProps} props
 */
function onClose(env, props) {
  const entry = env.state.peekSession(props.sessionId);
  if (!entry) return;
  entry.active = false;
  entry.selectedFilmstripId = null;
  entry.pointerState = null;
  if (entry.streamCtrl) {
    try {
      entry.streamCtrl.stop();
    } catch {
      // ignore
    }
  }
  // A closed panel shows no filmstrip: free its decoded images.
  env.state.releaseImages(entry);
  entry.uiVersion += 1;
  env.redraw();
}

/**
 * @param {any} env
 * @param {PanelProps} props
 */
function onFocus(env, props) {
  const entry = env.state.ensureSession(props.sessionId);
  entry.active = true;
  task.defer(() => {
    if (entry.active) void env.state.activateEntry(entry);
  });
}

/**
 * @param {any} env
 */
async function commandScreenshot(env) {
  const session = env.Sessions.Routed();
  if (!session) {
    env.Toast.Info(env.I18n.T("toast.noSession"));
    return;
  }
  const entry = env.state.ensureSession(session.id);
  if (!entry.attached || !entry.device) {
    await env.state.refreshState(session.id);
  }
  if (!entry.attached || !entry.device) {
    env.Toast.Info(env.I18n.T("toast.noDevice"));
    return;
  }
  await env.state.sendScreenshotToChat(entry);
}

/**
 * @param {any} env
 */
async function commandInstallLatest(env) {
  const session = env.Sessions.Routed();
  if (!session) {
    env.Toast.Info(env.I18n.T("toast.noSession"));
    return;
  }
  const entry = env.state.ensureSession(session.id);
  if (!entry.attached) {
    await env.state.refreshState(session.id);
  }
  if (!entry.attached || !entry.device) {
    env.Toast.Info(env.I18n.T("toast.noDevice"));
    return;
  }
  try {
    /** @type {Record<string, any>} */
    const input = { sessionID: session.id, action: "install", latest: true, launch: true };
    if (session.directory) input.directory = session.directory;
    await env.rpc("apk", input);
    env.Toast.Success(env.I18n.T("apps.installed", { name: env.I18n.T("apps.latest") }));
    void env.state.loadApks(entry);
  } catch (err) {
    env.Toast.Error(env.I18n.T("toast.install.failed"), errorMessage(err));
  }
}

/**
 * @param {any} env
 */
async function commandRefresh(env) {
  const ok = await env.state.refreshAll(true);
  if (ok) {
    env.Toast.Success(env.I18n.T("toast.refreshed"));
    return;
  }
  let detail = "";
  for (const entry of env.state.bySession.values()) {
    if (entry.lastRefreshError) {
      detail = entry.lastRefreshError;
      break;
    }
  }
  env.Toast.Error(env.I18n.T("toast.error.title"), detail || undefined);
}

module.exports = {
  allDevices,
  badgeForDevice,
  buildDevicePicker,
  commandInstallLatest,
  commandRefresh,
  commandScreenshot,
  filteredLogs,
  mergeAvds,
  onClose,
  onFocus,
  openCustomFormFactorDialog,
  openDevicePicker,
  openSnapshotsDialog,
  openWirelessDialog,
  refreshNow,
  renderDevicePicker,
  renderPanel,
};
