// Android Panel GUI window half (OpenCode Desktop plugin contract 1.22).

"use strict";

const plugin = require("@opencode/plugin");
const panel = require("./panel");
const dialogs = require("./dialogs");
const stateMod = require("./state");
const localAdbMod = require("./local-adb");
const rpcMod = require("./rpc");

module.exports = plugin.defineWindow((ctx) => {
  const I18n = ctx.GetService("I18n");
  const Server = ctx.GetService("Server");
  const Servers = ctx.GetService("Servers");
  const Sessions = ctx.GetService("Sessions");
  let Process = null;
  try {
    Process = ctx.GetService("Process");
  } catch {
    Process = null;
  }
  const Store = ctx.GetService("Store");
  const Toast = ctx.GetService("Toast");
  const Popover = ctx.GetService("Popover");
  const Dialog = ctx.GetService("Dialog");
  const Menu = ctx.GetService("Menu");
  const Layout = ctx.GetService("Layout");
  const Commands = ctx.GetService("Commands");
  const App = ctx.GetService("App");
  const System = ctx.GetService("System");
  const Workspace = ctx.GetService("Workspace");
  const Composer = ctx.GetService("Composer");
  const Images = ctx.GetService("Images");
  let WebSocket = null;
  try {
    const ws = ctx.GetService("WebSocket");
    if (ws && typeof ws.Connect === "function") WebSocket = ws;
  } catch {
    WebSocket = null;
  }
  void Workspace;
  void Commands;

  const settingsStore = Store.Value("settings", stateMod.DEFAULT_SETTINGS);
  const panelStateStore = Store.SessionValue("panel-state", {
    mode: "screen",
    filmstripOpen: false,
  });
  const changed = ctx.CreateSignal();

  /** @type {any} */
  const env = {
    ctx,
    I18n,
    Server,
    Servers,
    Sessions,
    Process,
    Store,
    Toast,
    Popover,
    Dialog,
    Menu,
    Layout,
    Commands,
    App,
    System,
    Workspace,
    Composer,
    Images,
    WebSocket,
    settingsStore,
    panelStateStore,
    changed,
    disposed: false,
    state: null,
    localAdb: null,
    rpc: null,
    editors: {
      package: ctx.CreateEditor(""),
      url: ctx.CreateEditor(""),
      logFilter: ctx.CreateEditor(""),
      wirelessAddress: ctx.CreateEditor(""),
      wirelessCode: ctx.CreateEditor(""),
      customWidth: ctx.CreateEditor("1080"),
      customHeight: ctx.CreateEditor("2400"),
      customDensity: ctx.CreateEditor("420"),
      snapshotName: ctx.CreateEditor(""),
      adbPath: ctx.CreateEditor(""),
    },
    redraw() {
      if (!env.disposed) changed.Fire();
    },
    isLocalServer() {
      return rpcMod.isLocalServer(Server, Servers);
    },
  };

  /**
   * @param {string} method
   * @param {Record<string, any>} [input]
   * @param {ServerRequestOptions} [opts]
   */
  env.rpc = (method, input, opts) => rpcMod.callRpc(Server, method, input, opts);

  env.state = stateMod.createState(env);
  env.localAdb = localAdbMod.createLocalAdb({
    I18n,
    App,
    Process,
    Store,
    System,
    Server,
    Servers,
    Sessions,
    rpc: env.rpc,
    isLocalServer: env.isLocalServer,
    getSettings: () => env.state.getSettings(),
    getSessionIds: () => env.state.sessionIds(),
    onLocalChange: () => env.redraw(),
  });
  env.state.attachLocalAdb(env.localAdb);

  const savedSettings = env.state.getSettings();
  env.editors.adbPath.SetText(savedSettings.adbPath);

  const dialogUi = dialogs.createDialogs(env);
  env.dialogUi = dialogUi;

  /**
   * @param {string} sessionId
   * @returns {any | null}
   */
  function findSession(sessionId) {
    if (!sessionId) return null;
    try {
      const direct = Sessions.Get(sessionId);
      if (direct) return direct;
    } catch {
      // fall through to the list search
    }
    try {
      const list = Sessions.List({ server: "*" });
      if (Array.isArray(list)) {
        for (const session of list) {
          if (session && session.id === sessionId) return session;
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  // --- Panel ---------------------------------------------------------------------------------

  ctx.AddPanel({
    id: "main",
    title: I18n.T("panel.title"),
    description: I18n.T("panel.description"),
    icon: "android-device",
    launcher: false,
    order: 26,
    width: 440,
    mobile: {
      title: I18n.T("panel.title"),
      order: 26,
      kind: "menu",
      icon: "android-device",
      cached: true,
    },
    tabTitle(sessionId) {
      env.changed.Version();
      I18n.Locale().id;
      const entry = env.state.peekSession(sessionId);
      if (entry && entry.attached && entry.device && entry.device.name) {
        return entry.device.name;
      }
      return I18n.T("panel.title");
    },
    render(view, props) {
      return panel.renderPanel(env, view, props);
    },
    onClose(props) {
      panel.onClose(env, props);
    },
    onFocus(props) {
      panel.onFocus(env, props);
    },
  });

  // --- Commands ------------------------------------------------------------------------------

  ctx.AddCommand({
    id: "toggle",
    title: I18n.T("command.toggle"),
    description: I18n.T("command.toggle.description"),
    group: I18n.T("command.category.view"),
    section: "session",
    slash: { name: "android" },
    bind: "mod+alt+a",
    keywords: "android emulator device mirror panel adb",
    requiresSession: true,
    run() {
      Layout.TogglePanel("main");
    },
  });

  ctx.AddCommand({
    id: "screenshot",
    title: I18n.T("command.screenshot"),
    description: I18n.T("command.screenshot.description"),
    group: I18n.T("command.category"),
    keywords: "android screenshot attach chat device",
    requiresSession: true,
    run() {
      return panel.commandScreenshot(env);
    },
  });

  ctx.AddCommand({
    id: "install-latest",
    title: I18n.T("command.installLatest"),
    description: I18n.T("command.installLatest.description"),
    group: I18n.T("command.category"),
    keywords: "android apk install launch build gradle flutter react native",
    requiresSession: true,
    run() {
      return panel.commandInstallLatest(env);
    },
  });

  ctx.AddCommand({
    id: "refresh",
    title: I18n.T("command.refresh"),
    description: I18n.T("command.refresh.description"),
    group: I18n.T("command.category"),
    keywords: "android refresh devices adb",
    run() {
      return panel.commandRefresh(env);
    },
  });

  ctx.AddCommand({
    id: "settings",
    title: I18n.T("command.settings"),
    description: I18n.T("command.settings.description"),
    group: I18n.T("command.category"),
    keywords: "android settings adb stream",
    run() {
      Layout.OpenSettings("android-panel");
    },
  });

  // --- Menus, titlebar, composer pill --------------------------------------------------------
  // Matches OpenCode's built-in Browser/Terminal plugins: launcher: false on AddPanel + one
  // session.panel menu item carrying keybind so the + menu & New tab show the shortcut chip.

  ctx.AddMenuItem({
    menu: "session.panel",
    id: "android-panel",
    title: I18n.T("panel.title"),
    description: I18n.T("panel.description"),
    icon: "android-device",
    order: 26,
    keybind: "android-panel.toggle",
    opened: (sessionId) => {
      try {
        return Layout.PanelState("main", sessionId) !== "closed";
      } catch {
        return false;
      }
    },
    run(sessionId) {
      if (typeof sessionId === "string" && sessionId) {
        Layout.OpenPanel("main", { sessionId });
      } else {
        Layout.OpenPanel("main");
      }
    },
  });

  ctx.AddMenuItem({
    menu: "composer.add",
    id: "android-screenshot",
    title: I18n.T("command.screenshot"),
    icon: "outline-photo",
    order: 45,
    when: () => Composer.Active(),
    run() {
      void panel.commandScreenshot(env);
    },
  });

  ctx.AddTitlebarItem({
    id: "android-status",
    show() {
      env.changed.Version();
      I18n.Locale().id;
      const session = Sessions.Routed();
      if (!session) return null;
      const entry = env.state.peekSession(session.id);
      if (!entry || !entry.attached || !entry.device) return null;
      let visible = false;
      try {
        visible = Layout.PanelState("main", session.id) === "visible";
      } catch {
        visible = false;
      }
      return {
        label: entry.device.name || I18n.T("panel.title"),
        title: I18n.T("titlebar.title"),
        icon: "android-device",
        busy: !!entry.busy,
        pressed: visible,
      };
    },
    run() {
      Layout.TogglePanel("main");
    },
  });

  ctx.AddComposerPill({
    id: "android-pill",
    order: 45,
    show(props) {
      env.changed.Version();
      I18n.Locale().id;
      const entry = env.state.peekSession(props.sessionId);
      if (!entry || !entry.attached || !entry.device) return null;
      const busy = !!entry.busy;
      const name = entry.device.name || I18n.T("panel.title");
      return {
        label: busy ? I18n.T("pill.attachedBusy", { name }) : name,
        icon: "android-device",
        tone: busy ? "accent" : "success",
        title: I18n.T("pill.title"),
      };
    },
    run(props) {
      Layout.OpenPanel("main", { sessionId: props.sessionId });
    },
  });

  // --- Popover, dialogs, settings page -------------------------------------------------------

  ctx.AddPopover({
    id: "device-picker",
    title: I18n.T("panel.header.devicePicker"),
    width: 328,
    render(view, props) {
      return dialogUi.renderDevicePicker(view, props);
    },
  });

  ctx.AddDialog({
    id: "wireless-adb",
    title: I18n.T("wireless.title"),
    size: "normal",
    render(view, props) {
      return dialogUi.renderWireless(view, props);
    },
    onDismiss() {
      dialogUi.onDismissWireless();
    },
  });

  ctx.AddDialog({
    id: "snapshots",
    title: I18n.T("snapshots.title"),
    size: "normal",
    render(view, props) {
      return dialogUi.renderSnapshots(view, props);
    },
    onDismiss() {
      dialogUi.onDismissSnapshots();
    },
  });

  ctx.AddDialog({
    id: "custom-form-factor",
    title: I18n.T("formFactor.title"),
    size: "normal",
    render(view, props) {
      return dialogUi.renderCustomFormFactor(view, props);
    },
    onDismiss() {
      dialogUi.onDismissCustomFormFactor();
    },
  });

  ctx.AddSettingsPage({
    id: "android-panel",
    title: I18n.T("settings.title"),
    description: I18n.T("settings.description"),
    icon: "android-device",
    entries: dialogs.settingsEntries(I18n),
    render(view, props) {
      return dialogUi.renderSettings(view, props);
    },
  });

  // --- Server events -------------------------------------------------------------------------

  Server.OnEvent("rpc.android-panel.changed").Connect((event) => {
    const data = stateMod.unwrapEventPayload(event && event.data);
    if (!data || typeof data !== "object") return;
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
    if (!sessionID) return;
    if (data.state && typeof data.state === "object") {
      env.state.applyPanelState(sessionID, data.state);
    } else {
      void env.state.refreshState(sessionID);
    }
  });

  Server.OnEvent("rpc.android-panel.activity").Connect((event) => {
    const data = stateMod.unwrapEventPayload(event && event.data);
    if (!data || typeof data !== "object") return;
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
    if (!sessionID) return;
    env.state.applyActivity(sessionID, data);
    if (data.active === true && env.state.getSettings().autoOpen) {
      const session = findSession(sessionID);
      if (session) {
        let panelState = "closed";
        try {
          panelState = Layout.PanelState("main", sessionID);
        } catch {
          panelState = "closed";
        }
        let routed = false;
        try {
          const current = Sessions.Routed();
          routed = !!current && current.id === sessionID;
        } catch {
          routed = false;
        }
        if (routed && panelState !== "visible") {
          Layout.OpenPanel("main", { sessionId: sessionID });
        } else if (!routed && panelState === "closed") {
          // Another session's agent: add the tab there without taking the user's view.
          Layout.OpenPanel("main", { sessionId: sessionID, background: true });
        }
      }
    }
  });

  Server.OnEvent("rpc.android-panel.touch").Connect((event) => {
    const data = stateMod.unwrapEventPayload(event && event.data);
    if (!data || typeof data !== "object") return;
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
    if (!sessionID) return;
    if (data.trail && typeof data.trail === "object") {
      env.state.pushTrail(sessionID, data.trail);
    }
  });

  Server.OnEvent("rpc.android-panel.crash").Connect((event) => {
    const data = stateMod.unwrapEventPayload(event && event.data);
    if (!data || typeof data !== "object") return;
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
    const crash = data.crash && typeof data.crash === "object" ? data.crash : null;
    if (!sessionID || !crash) return;
    env.state.applyCrash(sessionID, crash);
    const entry = env.state.ensureSession(sessionID);
    const exception = String(crash.exception || "");
    // Announce and toast each crash once, however often the server repeats it.
    if (entry.lastCrashToastId !== crash.id) {
      entry.lastCrashToastId = crash.id;
      App.Announce(I18n.T("toast.crash.announce", { exception }), "assertive");
      Toast.Show({
        title: I18n.T("toast.crash.title"),
        description: I18n.T("toast.crash.description", {
          process: crash.processName || crash.packageName || I18n.T("panel.title"),
          exception: exception || I18n.T("logs.crash.title"),
        }),
        variant: "error",
        icon: "warning",
        duration: 12,
        actions: [
          {
            label: I18n.T("toast.crash.openLogs"),
            variant: "primary",
            run: () => {
              Layout.OpenPanel("main", { sessionId: sessionID });
              env.state.setMode(sessionID, "logs");
            },
          },
          {
            label: I18n.T("toast.crash.sendToChat"),
            variant: "secondary",
            run: () => {
              void env.state.sendCrashToChat(entry, crash);
            },
          },
        ],
      });
    }
  });

  Server.OnEvent("rpc.android-panel.filmstrip").Connect((event) => {
    const data = stateMod.unwrapEventPayload(event && event.data);
    if (!data || typeof data !== "object") return;
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
    if (!sessionID) return;
    env.state.pushFilmstripEvent(sessionID, data);
  });

  // --- Store, lifecycle, focus and visibility ------------------------------------------------

  settingsStore.Changed.Connect((value) => {
    env.state.onSettingsChanged(value);
    dialogUi.syncSettings(value);
  });

  panelStateStore.Changed.Connect((sessionId, value) => {
    env.state.onPanelStoreChanged(sessionId, value);
  });

  I18n.Changed.Connect(() => {
    env.redraw();
  });

  ctx.FocusChanged.Connect((focused) => {
    env.state.setFocused(focused === true);
  });

  App.VisibilityChanged.Connect((visible) => {
    env.state.setVisible(visible === true);
  });

  Sessions.RoutedChanged.Connect(() => {
    for (const entry of env.state.bySession.values()) {
      if (!entry.active) continue;
      let visible = false;
      try {
        visible = Layout.PanelState("main", entry.sessionId) === "visible";
      } catch {
        visible = false;
      }
      if (!visible) env.state.setEntryActive(entry.sessionId, false);
    }
    env.redraw();
  });

  Server.Connected.Connect((up) => {
    if (up) {
      void env.state.refreshAll(false);
      if (env.localAdb) void env.localAdb.configure();
    }
  });

  Servers.Changed.Connect(() => {
    if (env.localAdb) void env.localAdb.configure();
    env.redraw();
  });

  ctx.Disposing.Connect(() => {
    env.disposed = true;
    try {
      env.state.dispose();
    } catch {
      // ignore
    }
    try {
      if (env.localAdb) env.localAdb.dispose();
    } catch {
      // ignore
    }
    try {
      dialogUi.dispose();
    } catch {
      // ignore
    }
  });

  // Kick off settings sync and Desktop-local ADB / bridge discovery.
  env.state.onSettingsChanged(settingsStore.Get());
});
