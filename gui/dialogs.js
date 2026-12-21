// Popover/dialog renderers and the Android Panel settings page.

"use strict";

const ui = require("@opencode/ui");
const { errorMessage } = require("./rpc");
const { STREAM_PRESETS, matchStreamPreset } = require("./state");

/**
 * @param {any} I18n
 * @returns {Array<{ id: string, title: string, description: string, keywords: string }>}
 */
function settingsEntries(I18n) {
  return [
    {
      id: "settings-host-mode",
      title: I18n.T("settings.hostMode.title"),
      description: I18n.T("settings.hostMode.description"),
      keywords: "device host server desktop local adb bridge remote",
    },
    {
      id: "settings-stream-mode",
      title: I18n.T("settings.streamMode.title"),
      description: I18n.T("settings.streamMode.description"),
      keywords: "stream mode mjpeg screencap capture video frames",
    },
    {
      id: "settings-fps",
      title: I18n.T("settings.fps.title"),
      description: I18n.T("settings.fps.description"),
      keywords: "fps frame rate frames speed smooth",
    },
    {
      id: "settings-max-width",
      title: I18n.T("settings.maxWidth.title"),
      description: I18n.T("settings.maxWidth.description"),
      keywords: "width resolution quality sharpness size",
    },
    {
      id: "settings-headless",
      title: I18n.T("settings.headless.title"),
      description: I18n.T("settings.headless.description"),
      keywords: "headless emulator window avd",
    },
    {
      id: "settings-auto-open",
      title: I18n.T("settings.autoOpen.title"),
      description: I18n.T("settings.autoOpen.description"),
      keywords: "auto open panel agent activity",
    },
    {
      id: "settings-touch-trails",
      title: I18n.T("settings.touchTrails.title"),
      description: I18n.T("settings.touchTrails.description"),
      keywords: "touch trails taps swipes overlay agent",
    },
    {
      id: "settings-filmstrip",
      title: I18n.T("settings.filmstrip.title"),
      description: I18n.T("settings.filmstrip.description"),
      keywords: "filmstrip actions history screenshots tray",
    },
    {
      id: "settings-adb-path",
      title: I18n.T("settings.adbPath.title"),
      description: I18n.T("settings.adbPath.description"),
      keywords: "adb path binary executable android sdk platform-tools",
    },
    {
      id: "settings-tools",
      title: I18n.T("settings.tools.title"),
      description: I18n.T("settings.tools.description"),
      keywords: "tools adb emulator ffmpeg detect sdk",
    },
  ];
}

/**
 * @param {any} env
 */
function createDialogs(env) {
  // Renders only read these; opening a dialog, its handlers and deferred tasks write them.
  /** @type {{ busy: boolean, error: string, message: string, services: Array<{ name: string, type: string, address: string }> }} */
  const wirelessState = {
    busy: false,
    error: "",
    message: "",
    services: [],
  };
  /** @type {{ sessionId: string, avdName: string, loadedFor: string, pendingKey: string, loading: boolean, busy: string, error: string, message: string, confirmDelete: string, snapshots: Array<{ name: string, detail: string }> }} */
  const snapshotsState = {
    sessionId: "",
    avdName: "",
    loadedFor: "",
    pendingKey: "",
    loading: false,
    busy: "",
    error: "",
    message: "",
    confirmDelete: "",
    snapshots: [],
  };
  /** @type {{ busy: boolean, error: string }} */
  const formState = {
    busy: false,
    error: "",
  };
  /** The ADB path last copied from the settings store into its editor. */
  let syncedAdbPath = env.state.getSettings().adbPath;
  /** Counts changes to the dialogs' own state: the version their renders rebuild on. */
  let dialogRev = 0;

  /** Call after changing a dialog's state: the open dialog redraws, and only it. */
  function redrawDialogs() {
    dialogRev += 1;
    env.redraw();
  }

  /**
   * @param {string} sessionId
   */
  function buildWireless(sessionId) {
    const I18n = env.I18n;
    const rows = [];
    rows.push(
      ui.col({ w: "full", gap: 4 }, [
        ui.text(I18n.T("wireless.address"), { size: 12, color: "text-muted" }),
        ui.field({
          key: "wireless-dialog-address",
          editor: env.editors.wirelessAddress,
          placeholder: I18n.T("wireless.addressPlaceholder"),
          size: "small",
          icon: "link",
          clearable: true,
          mono: true,
        }),
      ]),
    );
    rows.push(
      ui.col({ w: "full", gap: 4 }, [
        ui.text(I18n.T("wireless.code"), { size: 12, color: "text-muted" }),
        ui.field({
          key: "wireless-dialog-code",
          editor: env.editors.wirelessCode,
          placeholder: I18n.T("wireless.codePlaceholder"),
          size: "small",
          mono: true,
        }),
      ]),
    );
    if (wirelessState.error) {
      rows.push(
        ui.text(wirelessState.error, {
          size: 12,
          lineHeight: 18,
          color: "status-danger",
          role: "alert",
          wrap: true,
        }),
      );
    } else if (wirelessState.message) {
      rows.push(
        ui.text(wirelessState.message, {
          size: 12,
          lineHeight: 18,
          color: "text-muted",
          wrap: true,
        }),
      );
    }
    if (wirelessState.services.length > 0) {
      const serviceRows = [];
      for (const svc of wirelessState.services.slice(0, 8)) {
        const label = `${svc.name || svc.address || ""}${svc.address && svc.name ? ` · ${svc.address}` : ""}`;
        serviceRows.push(
          ui.row(
            {
              key: `wireless-svc-${svc.address || svc.name}`,
              w: "full",
              role: "button",
              focusable: true,
              label,
              align: "center",
              gap: 6,
              px: 8,
              py: 5,
              radius: 4,
              fill: "surface-1",
              hover: "surface-hover",
              press: "surface-press",
              hoverTransition: "instant",
              onPress: () => {
                if (svc.address) {
                  env.editors.wirelessAddress.SetText(svc.address);
                  wirelessState.error = "";
                  redrawDialogs();
                }
              },
            },
            [
              ui.icon("link", { size: 13, color: "icon-weak" }),
              ui.col({ grow: 1, shrink: true, minW: 0, gap: 1 }, [
                ui.text(svc.name || svc.address || "", {
                  size: 12,
                  color: "text-base",
                  truncate: true,
                  noWrap: true,
                }),
                ui.text(svc.address || svc.type || "", {
                  size: 11,
                  color: "text-weaker",
                  truncate: true,
                  noWrap: true,
                }),
              ]),
            ],
          ),
        );
      }
      rows.push(
        ui.col({ key: "wireless-services", w: "full", gap: 3, maxH: 150, scrollY: true }, serviceRows),
      );
    }
    rows.push(
      ui.row({ w: "full", gap: 6, wrap: true, align: "center" }, [
        ui.button({
          key: "wireless-dialog-pair",
          text: I18n.T("wireless.pair"),
          icon: "outline-pair",
          variant: "contrast",
          size: "small",
          loading: wirelessState.busy,
          disabled: wirelessState.busy,
          onPress: () => {
            void runWireless(sessionId, "pair");
          },
        }),
        ui.button({
          key: "wireless-dialog-connect",
          text: I18n.T("wireless.connect"),
          icon: "link",
          variant: "neutral",
          size: "small",
          disabled: wirelessState.busy,
          onPress: () => {
            void runWireless(sessionId, "connect");
          },
        }),
        ui.button({
          key: "wireless-dialog-discover",
          text: I18n.T("wireless.discover"),
          icon: "magnifying-glass",
          variant: "ghost-muted",
          size: "small",
          disabled: wirelessState.busy,
          onPress: () => {
            void runWireless(sessionId, "discover");
          },
        }),
      ]),
    );
    rows.push(
      ui.row({ w: "full", justify: "end", gap: 6 }, [
        ui.button({
          key: "wireless-dialog-cancel",
          text: I18n.T("common.cancel"),
          variant: "ghost-muted",
          size: "small",
          autofocus: true,
          onPress: () => env.Dialog.Close(),
        }),
      ]),
    );
    return ui.col({ key: "wireless-dialog", w: "full", gap: 12, pad: 16 }, [
      ui.dialogHeader({
        key: "wireless-dialog-header",
        title: I18n.T("wireless.title"),
        description: I18n.T("wireless.description"),
        closeLabel: I18n.T("common.close"),
      }),
      ui.text(I18n.T("wireless.hint"), {
        size: 12,
        lineHeight: 18,
        color: "text-muted",
        wrap: true,
      }),
      ...rows,
    ]);
  }

  /**
   * @param {string} sessionId
   * @param {"pair" | "connect" | "discover"} action
   */
  async function runWireless(sessionId, action) {
    if (wirelessState.busy) return;
    const I18n = env.I18n;
    const entry = env.state.ensureSession(sessionId);
    if (!entry) return;
    const address = String(env.editors.wirelessAddress.Text() || "").trim();
    const code = String(env.editors.wirelessCode.Text() || "").trim();
    if (action === "pair" && (!address || !code)) {
      wirelessState.error = I18n.T("wireless.missingPair");
      redrawDialogs();
      return;
    }
    if (action === "connect" && !address) {
      wirelessState.error = I18n.T("wireless.missingAddress");
      redrawDialogs();
      return;
    }
    wirelessState.busy = true;
    wirelessState.error = "";
    wirelessState.message = "";
    redrawDialogs();
    try {
      /** @type {Record<string, any>} */
      let input;
      if (action === "pair") {
        input = { sessionID: entry.sessionId, action: "pair", address, code };
      } else if (action === "connect") {
        input = { sessionID: entry.sessionId, action: "connect", address };
      } else {
        input = { sessionID: entry.sessionId, action: "discover" };
      }
      const out =
        action === "discover"
          ? await env.state.wirelessCall(
              entry,
              ["discover", "mdns", "discoverMdns", "list"],
              {},
            )
          : await env.rpc("wireless", input);
      if (action === "discover") {
        /** @type {any[]} */
        let list = [];
        if (Array.isArray(out)) list = out;
        else if (out && typeof out === "object") {
          if (Array.isArray(out.services)) list = out.services;
          else if (Array.isArray(out.devices)) list = out.devices;
        }
        /** @type {Array<{ name: string, type: string, address: string }>} */
        const services = [];
        for (const raw of list) {
          if (typeof raw === "string") {
            services.push({ name: raw, type: "", address: raw });
          } else if (raw && typeof raw === "object") {
            const addr = String(
              raw.address || raw.addressPort || raw.hostPort || raw.addressWithPort || raw.host || "",
            );
            const name = String(raw.name || raw.serviceName || raw.instance || "");
            if (addr || name) {
              services.push({ name, type: String(raw.type || raw.serviceType || ""), address: addr });
            }
          }
        }
        wirelessState.services = services;
        wirelessState.message =
          services.length > 0
            ? I18n.T("wireless.discoverSuccess", { count: services.length })
            : I18n.T("wireless.discoverEmpty");
      } else {
        wirelessState.message =
          action === "pair"
            ? I18n.T("wireless.pairSuccess", { address })
            : I18n.T("wireless.connectSuccess", { address });
        void env.state.refreshDevices(entry.sessionId, true);
      }
      if (env.localAdb) void env.localAdb.refresh(false);
    } catch (err) {
      wirelessState.error = errorMessage(err);
    } finally {
      wirelessState.busy = false;
      redrawDialogs();
    }
  }

  /**
   * @param {View} view
   * @param {DialogProps} props
   */
  function renderWireless(view, props) {
    const data = props && props.data ? props.data : {};
    const sessionId = typeof data.sessionId === "string" ? data.sessionId : "";
    // Read so the host renders again on a change; the dialog rebuilds on its own version.
    env.changed.Version();
    const version = [
      dialogRev,
      env.I18n.Locale().id,
      view.dark ? "d" : "l",
      sessionId,
      env.editors.wirelessAddress.Version(),
      env.editors.wirelessCode.Version(),
      wirelessState.busy ? 1 : 0,
      wirelessState.error,
      wirelessState.message,
      wirelessState.services.length,
    ].join("|");
    return view.Memo("android-wireless-dialog", version, () => buildWireless(sessionId));
  }

  /**
   * Points the snapshots dialog at an AVD and starts listing its snapshots. Call it when
   * opening the dialog; a render that finds no state for its AVD defers it here.
   * @param {string} sessionId
   * @param {string} avdName
   */
  function openSnapshots(sessionId, avdName) {
    const key = `${sessionId}:${avdName}`;
    snapshotsState.loadedFor = key;
    snapshotsState.pendingKey = "";
    snapshotsState.sessionId = sessionId;
    snapshotsState.avdName = avdName;
    snapshotsState.snapshots = [];
    snapshotsState.error = "";
    snapshotsState.message = "";
    snapshotsState.confirmDelete = "";
    snapshotsState.busy = "";
    snapshotsState.loading = !!avdName;
    redrawDialogs();
    if (avdName) void loadSnapshots();
  }

  async function loadSnapshots() {
    const sessionId = snapshotsState.sessionId;
    const avdName = snapshotsState.avdName;
    if (!avdName) return;
    const entry = env.state.ensureSession(sessionId);
    const key = `${sessionId}:${avdName}`;
    if (!entry) {
      if (snapshotsState.loadedFor === key) {
        snapshotsState.loading = false;
        redrawDialogs();
      }
      return;
    }
    snapshotsState.loading = true;
    snapshotsState.error = "";
    redrawDialogs();
    try {
      const out = await env.state.avdCall(
        entry,
        ["snapshots", "listSnapshots", "snapshotList", "snapshot-list"],
        { name: avdName },
      );
      /** @type {any[]} */
      let list = [];
      if (Array.isArray(out)) list = out;
      else if (out && typeof out === "object") {
        if (Array.isArray(out.snapshots)) list = out.snapshots;
        else if (Array.isArray(out.items)) list = out.items;
      }
      /** @type {Array<{ name: string, detail: string }>} */
      const parsed = [];
      for (const raw of list) {
        if (typeof raw === "string" && raw) {
          parsed.push({ name: raw, detail: "" });
        } else if (raw && typeof raw === "object") {
          const name = String(raw.name || raw.snapshot || raw.id || "");
          if (name) {
            parsed.push({
              name,
              detail: String(raw.detail || raw.description || raw.timestamp || ""),
            });
          }
        }
      }
      if (snapshotsState.loadedFor === key) {
        snapshotsState.snapshots = parsed;
      }
    } catch (err) {
      if (snapshotsState.loadedFor === key) {
        snapshotsState.error = errorMessage(err);
      }
    } finally {
      if (snapshotsState.loadedFor === key) {
        snapshotsState.loading = false;
        redrawDialogs();
      }
    }
  }

  /**
   * @param {"save" | "load" | "delete"} action
   * @param {string} [nameArg]
   */
  async function runSnapshotAction(action, nameArg) {
    const I18n = env.I18n;
    const entry = env.state.ensureSession(snapshotsState.sessionId);
    if (!entry) return;
    const avdName = snapshotsState.avdName;
    let name = nameArg || "";
    if (action === "save") {
      name = String(env.editors.snapshotName.Text() || "").trim();
      if (!name) {
        snapshotsState.error = I18n.T("snapshots.nameRequired");
        redrawDialogs();
        return;
      }
    }
    if (!name) return;
    snapshotsState.busy = action;
    snapshotsState.error = "";
    snapshotsState.message = "";
    redrawDialogs();
    try {
      if (action === "save") {
        await env.state.avdCall(
          entry,
          ["snapshot", "saveSnapshot", "snapshotSave", "snapshotsSave", "save-snapshot"],
          { name: avdName, snapshot: name },
        );
        snapshotsState.message = I18n.T("snapshots.saved", { name });
        env.editors.snapshotName.SetText("");
      } else if (action === "load") {
        await env.state.avdCall(
          entry,
          ["loadSnapshot", "snapshotLoad", "load-snapshot"],
          { name: avdName, snapshot: name },
        );
        snapshotsState.message = I18n.T("snapshots.loaded", { name });
      } else {
        await env.state.avdCall(
          entry,
          ["deleteSnapshot", "snapshotDelete", "delete-snapshot"],
          { name: avdName, snapshot: name, confirm: true },
        );
        snapshotsState.message = I18n.T("snapshots.deleted", { name });
        snapshotsState.confirmDelete = "";
      }
      await loadSnapshots();
    } catch (err) {
      snapshotsState.error = errorMessage(err);
    } finally {
      snapshotsState.busy = "";
      redrawDialogs();
    }
  }

  /**
   * @param {string} key
   * @param {string} avdName
   */
  function buildSnapshots(key, avdName) {
    const I18n = env.I18n;
    // Until the deferred open runs for this AVD, show it loading, never another AVD's list.
    const current = snapshotsState.loadedFor === key;
    const loading = !current || snapshotsState.loading;
    const snapshots = current ? snapshotsState.snapshots : [];
    const error = current ? snapshotsState.error : "";
    const message = current ? snapshotsState.message : "";
    const rows = [];
    rows.push(
      ui.col({ w: "full", gap: 4 }, [
        ui.text(I18n.T("snapshots.nameLabel"), { size: 12, color: "text-muted" }),
        ui.row({ w: "full", gap: 6, align: "center" }, [
          ui.field({
            key: "snapshots-name-field",
            editor: env.editors.snapshotName,
            placeholder: I18n.T("snapshots.namePlaceholder"),
            size: "small",
            mono: true,
            grow: 1,
            minW: 0,
          }),
          ui.button({
            key: "snapshots-save",
            text: I18n.T("snapshots.save"),
            icon: "plus",
            variant: "contrast",
            size: "small",
            loading: current && snapshotsState.busy === "save",
            disabled: !current || !!snapshotsState.busy,
            onPress: () => {
              void runSnapshotAction("save");
            },
          }),
        ]),
      ]),
    );
    if (error) {
      rows.push(
        ui.text(error, {
          size: 12,
          lineHeight: 18,
          color: "status-danger",
          role: "alert",
          wrap: true,
        }),
      );
    } else if (message) {
      rows.push(
        ui.text(message, { size: 12, color: "text-muted", wrap: true }),
      );
    }
    /** @type {any[]} */
    const listRows = [];
    if (loading) {
      listRows.push(
        ui.row({ key: "snapshots-loading", w: "full", align: "center", gap: 8, py: 8 }, [
          ui.loader({ size: 14 }),
          ui.text(I18n.T("common.loading"), { size: 12, color: "text-muted" }),
        ]),
      );
    } else if (snapshots.length === 0) {
      listRows.push(
        ui.text(I18n.T("snapshots.empty"), {
          key: "snapshots-empty",
          size: 12,
          color: "text-muted",
          wrap: true,
          w: "full",
          py: 6,
        }),
      );
    } else {
      for (const snap of snapshots) {
        const confirming = snapshotsState.confirmDelete === snap.name;
        listRows.push(
          ui.col(
            {
              key: `snap-${snap.name}`,
              w: "full",
              gap: 4,
              px: 8,
              py: 6,
              radius: 6,
              fill: "surface-1",
              border: "border-weak",
              borderWidth: 0.5,
            },
            [
              ui.row({ w: "full", align: "center", gap: 8 }, [
                ui.icon("archive", { size: 14, color: "icon-weak" }),
                ui.col({ grow: 1, shrink: true, minW: 0, gap: 1 }, [
                  ui.text(snap.name, {
                    size: 12,
                    weight: "medium",
                    color: "text-strong",
                    truncate: true,
                    noWrap: true,
                  }),
                  snap.detail
                    ? ui.text(snap.detail, {
                        size: 11,
                        color: "text-muted",
                        truncate: true,
                        noWrap: true,
                      })
                    : null,
                ]),
              ]),
              confirming
                ? ui.col({ w: "full", gap: 4 }, [
                    ui.text(I18n.T("snapshots.deleteConfirmTitle", { name: snap.name }), {
                      size: 11,
                      color: "status-danger",
                      wrap: true,
                    }),
                    ui.row({ w: "full", gap: 6 }, [
                      ui.button({
                        key: `snap-delete-yes-${snap.name}`,
                        text: I18n.T("snapshots.deleteConfirmAction"),
                        variant: "danger",
                        size: "small",
                        loading: snapshotsState.busy === "delete",
                        disabled: !!snapshotsState.busy,
                        onPress: () => {
                          void runSnapshotAction("delete", snap.name);
                        },
                      }),
                      ui.button({
                        key: `snap-delete-no-${snap.name}`,
                        text: I18n.T("common.cancel"),
                        variant: "ghost-muted",
                        size: "small",
                        disabled: !!snapshotsState.busy,
                        onPress: () => {
                          snapshotsState.confirmDelete = "";
                          redrawDialogs();
                        },
                      }),
                    ]),
                  ])
                : ui.row({ w: "full", gap: 6, align: "center" }, [
                    ui.button({
                      key: `snap-load-${snap.name}`,
                      text: I18n.T("snapshots.load"),
                      icon: "download",
                      variant: "neutral",
                      size: "small",
                      loading: snapshotsState.busy === "load",
                      disabled: !!snapshotsState.busy,
                      onPress: () => {
                        void runSnapshotAction("load", snap.name);
                      },
                    }),
                    ui.iconButton({
                      key: `snap-delete-${snap.name}`,
                      icon: "outline-trash",
                      size: "small",
                      variant: "ghost-muted",
                      label: I18n.T("snapshots.delete"),
                      help: I18n.T("snapshots.delete"),
                      disabled: !!snapshotsState.busy,
                      onPress: () => {
                        snapshotsState.confirmDelete = snap.name;
                        redrawDialogs();
                      },
                    }),
                  ]),
            ],
          ),
        );
      }
    }
    rows.push(
      ui.col({ key: "snapshots-list", w: "full", gap: 4, maxH: 240, scrollY: true }, listRows),
    );
    rows.push(
      ui.row({ w: "full", gap: 8, justify: "end" }, [
        ui.button({
          key: "snapshots-close",
          text: I18n.T("common.close"),
          variant: "neutral",
          size: "small",
          autofocus: true,
          onPress: () => env.Dialog.Close(),
        }),
      ]),
    );
    return ui.col({ key: "snapshots-dialog", w: "full", gap: 12, pad: 16 }, [
      ui.dialogHeader({
        key: "snapshots-header",
        title: I18n.T("snapshots.title"),
        description: I18n.T("snapshots.description", { name: avdName }),
        closeLabel: I18n.T("common.close"),
      }),
      ...rows,
    ]);
  }

  /**
   * @param {View} view
   * @param {DialogProps} props
   */
  function renderSnapshots(view, props) {
    const data = props && props.data ? props.data : {};
    const sessionId = typeof data.sessionId === "string" ? data.sessionId : "";
    const avdName = typeof data.avdName === "string" ? data.avdName : "";
    const key = `${sessionId}:${avdName}`;
    // Opened without openSnapshots (e.g. restored by the host): initialize after this
    // render, once per AVD.
    if (snapshotsState.loadedFor !== key && snapshotsState.pendingKey !== key) {
      snapshotsState.pendingKey = key;
      task.defer(() => {
        if (snapshotsState.pendingKey === key && snapshotsState.loadedFor !== key) {
          openSnapshots(sessionId, avdName);
        }
      });
    }
    env.changed.Version();
    const version = [
      dialogRev,
      env.I18n.Locale().id,
      view.dark ? "d" : "l",
      env.editors.snapshotName.Version(),
      key,
      snapshotsState.loadedFor,
      snapshotsState.loading ? 1 : 0,
      snapshotsState.busy,
      snapshotsState.error,
      snapshotsState.message,
      snapshotsState.confirmDelete,
      snapshotsState.snapshots.length,
    ].join("|");
    return view.Memo("android-snapshots-dialog", version, () => buildSnapshots(key, avdName));
  }

  /**
   * @param {string} sessionId
   */
  function buildCustomFormFactor(sessionId) {
    const I18n = env.I18n;
    const fields = [
      { key: "custom-width-field", label: I18n.T("formFactor.width"), editor: env.editors.customWidth, placeholder: "1080" },
      { key: "custom-height-field", label: I18n.T("formFactor.height"), editor: env.editors.customHeight, placeholder: "2400" },
      { key: "custom-density-field", label: I18n.T("formFactor.density"), editor: env.editors.customDensity, placeholder: "420" },
    ];
    return ui.col({ key: "custom-form-factor-dialog", w: "full", gap: 12, pad: 16 }, [
      ui.dialogHeader({
        key: "custom-ff-header",
        title: I18n.T("formFactor.title"),
        description: I18n.T("formFactor.description"),
        closeLabel: I18n.T("common.close"),
      }),
      ui.row({ w: "full", gap: 8, align: "start", wrap: true }, fields.map((f) =>
        ui.col({ key: `custom-ff-col-${f.key}`, grow: 1, minW: 90, gap: 4 }, [
          ui.text(f.label, { size: 12, color: "text-muted" }),
          ui.field({
            key: f.key,
            editor: f.editor,
            placeholder: f.placeholder,
            size: "small",
            mono: true,
            grow: 1,
          }),
        ]),
      )),
      formState.error
        ? ui.text(formState.error, {
            size: 12,
            lineHeight: 18,
            color: "status-danger",
            role: "alert",
            wrap: true,
          })
        : null,
      ui.row({ w: "full", gap: 8, align: "center", wrap: true }, [
        ui.button({
          key: "custom-ff-reset",
          text: I18n.T("formFactor.reset"),
          icon: "refresh",
          variant: "neutral",
          size: "small",
          disabled: formState.busy,
          onPress: () => {
            void resetFormFactor(sessionId);
          },
        }),
        ui.spacer({ grow: 1 }),
        ui.button({
          key: "custom-ff-cancel",
          text: I18n.T("common.cancel"),
          variant: "ghost-muted",
          size: "small",
          autofocus: true,
          disabled: formState.busy,
          onPress: () => env.Dialog.Close(),
        }),
        ui.button({
          key: "custom-ff-apply",
          text: I18n.T("formFactor.apply"),
          icon: "check",
          variant: "contrast",
          size: "small",
          loading: formState.busy,
          disabled: formState.busy,
          onPress: () => {
            void applyCustomFormFactor(sessionId);
          },
        }),
      ]),
    ]);
  }

  /**
   * @param {string} sessionId
   */
  async function applyCustomFormFactor(sessionId) {
    const I18n = env.I18n;
    const width = Number.parseInt(String(env.editors.customWidth.Text() || ""), 10);
    const height = Number.parseInt(String(env.editors.customHeight.Text() || ""), 10);
    const density = Number.parseInt(String(env.editors.customDensity.Text() || ""), 10);
    if (
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      !Number.isFinite(density) ||
      width < 240 ||
      width > 4096 ||
      height < 240 ||
      height > 4096 ||
      density < 120 ||
      density > 640
    ) {
      formState.error = I18n.T("formFactor.invalid");
      redrawDialogs();
      return;
    }
    const entry = env.state.ensureSession(sessionId);
    if (!entry) return;
    formState.busy = true;
    formState.error = "";
    redrawDialogs();
    try {
      await env.state.applyFormFactor(entry, "custom", { width, height, density });
      formState.busy = false;
      env.Dialog.Close();
      env.Toast.Success(I18n.T("formFactor.applied"));
    } catch (err) {
      formState.error = errorMessage(err);
      formState.busy = false;
      redrawDialogs();
    }
  }

  /**
   * @param {string} sessionId
   */
  async function resetFormFactor(sessionId) {
    const I18n = env.I18n;
    const entry = env.state.ensureSession(sessionId);
    if (!entry) return;
    formState.busy = true;
    formState.error = "";
    redrawDialogs();
    try {
      await env.state.applyFormFactor(entry, "native");
      formState.busy = false;
      env.Dialog.Close();
      env.Toast.Success(I18n.T("formFactor.applied"));
    } catch (err) {
      formState.error = errorMessage(err);
      formState.busy = false;
      redrawDialogs();
    }
  }

  /**
   * @param {View} view
   * @param {DialogProps} props
   */
  function renderCustomFormFactor(view, props) {
    const data = props && props.data ? props.data : {};
    const sessionId = typeof data.sessionId === "string" ? data.sessionId : "";
    env.changed.Version();
    const version = [
      dialogRev,
      env.I18n.Locale().id,
      view.dark ? "d" : "l",
      sessionId,
      env.editors.customWidth.Version(),
      env.editors.customHeight.Version(),
      env.editors.customDensity.Version(),
      formState.busy ? 1 : 0,
      formState.error,
    ].join("|");
    return view.Memo("android-custom-form-factor-dialog", version, () =>
      buildCustomFormFactor(sessionId),
    );
  }

  /**
   * @param {View} view
   * @param {SettingsPageProps} props
   */
  function renderSettings(view, props) {
    const settings = env.state.getSettings();
    const adb = env.localAdb;
    const tools = adb ? adb.tools() : null;
    env.changed.Version();
    const version = [
      env.settingsStore.Version(),
      // A slider being dragged previews its value before the store has it.
      env.state.settingsDraftVersion(),
      env.I18n.Locale().id,
      view.dark ? "d" : "l",
      env.editors.adbPath.Version(),
      adb ? adb.version() : 0,
      props && props.target ? props.target : "",
    ].join("|");
    return view.Memo("android-settings-page", version, () => buildSettings(settings, tools));
  }

  /**
   * @param {any} settings
   * @param {any} tools
   */
  function buildSettings(settings, tools) {
    const I18n = env.I18n;
    const connectionRows = [];
    connectionRows.push(
      ui.settingsRow(
        {
          id: "settings-host-mode",
          title: I18n.T("settings.hostMode.title"),
          description: I18n.T("settings.hostMode.description"),
        },
        ui.select({
          key: "settings-host-mode-select",
          value: settings.hostMode,
          options: [
            { value: "auto", label: I18n.T("settings.hostMode.auto") },
            { value: "server", label: I18n.T("settings.hostMode.server") },
            { value: "local-desktop", label: I18n.T("settings.hostMode.localDesktop") },
          ],
          onChange: (event) => {
            if (event.value === "auto" || event.value === "server" || event.value === "local-desktop") {
              env.state.updateSettings({ hostMode: event.value });
            }
          },
        }),
      ),
    );
    connectionRows.push(
      ui.settingsRow(
        {
          id: "settings-adb-path",
          title: I18n.T("settings.adbPath.title"),
          description: I18n.T("settings.adbPath.description"),
        },
        ui.row({ gap: 6, align: "center" }, [
          ui.field({
            key: "settings-adb-path-field",
            editor: env.editors.adbPath,
            placeholder: I18n.T("settings.adbPath.placeholder"),
            size: "small",
            mono: true,
            clearable: true,
            w: 220,
          }),
          ui.button({
            key: "settings-adb-path-save",
            text: I18n.T("settings.adbPath.save"),
            variant: "neutral",
            size: "small",
            onPress: () => {
              const value = String(env.editors.adbPath.Text() || "").trim();
              env.state.updateSettings({ adbPath: value });
              if (env.localAdb) void env.localAdb.refreshTools(true);
              env.Toast.Success(I18n.T("settings.adbPath.saved"));
            },
          }),
        ]),
      ),
    );
    const toolLines = [];
    const toolDefs = [
      { key: "adb", label: I18n.T("settings.tools.adb"), info: tools ? tools.adb : null },
      { key: "emulator", label: I18n.T("settings.tools.emulator"), info: tools ? tools.emulator : null },
      { key: "ffmpeg", label: I18n.T("settings.tools.ffmpeg"), info: tools ? tools.ffmpeg : null },
    ];
    for (const def of toolDefs) {
      const available = !!(def.info && def.info.runnable);
      const text = available
        ? I18n.T("settings.tools.found", {
            version: def.info.version || I18n.T("settings.tools.available"),
            path: def.info.path || "",
          })
        : I18n.T("settings.tools.missing");
      toolLines.push(
        ui.row({ key: `settings-tool-${def.key}`, w: "full", align: "center", gap: 6 }, [
          ui.icon(available ? "check" : "close", {
            size: 12,
            color: available ? "status-success" : "text-faint",
          }),
          ui.text(def.label, { size: 12, color: "text-base", shrink: false }),
          ui.text(text, {
            size: 11,
            color: available ? "text-muted" : "text-weaker",
            truncate: true,
            noWrap: true,
            grow: 1,
            shrink: true,
            minW: 0,
            textAlign: "end",
          }),
        ]),
      );
    }
    connectionRows.push(
      ui.settingsRow(
        {
          id: "settings-tools",
          title: I18n.T("settings.tools.title"),
          description: I18n.T("settings.tools.description"),
        },
        ui.col({ gap: 6, w: 260, maxW: 300 }, [
          ...toolLines,
          ui.row({ w: "full" }, [
            ui.button({
              key: "settings-tools-refresh",
              text: I18n.T("settings.tools.refresh"),
              icon: "refresh",
              variant: "ghost-muted",
              size: "small",
              onPress: () => {
                if (env.localAdb) void env.localAdb.refreshTools(true);
              },
            }),
          ]),
        ]),
      ),
    );

    const streamRows = [];
    const preset = matchStreamPreset(settings);
    // Not a settings row of its own: the three presets only set the frame rate, width and
    // quality below, which stay the settings a search finds.
    streamRows.push(
      ui.row({ key: "settings-stream-presets", w: "full", gap: 16, py: 20, align: "center" }, [
        ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [
          ui.text(I18n.T("settings.streamPreset.title"), {
            size: 13,
            weight: "medium",
            lineHeight: 16,
            color: "text-base",
            wrap: true,
          }),
          ui.text(
            preset
              ? I18n.T("settings.streamPreset.description")
              : I18n.T("settings.streamPreset.custom", { fps: settings.fps, width: settings.maxWidth }),
            { size: 13, lineHeight: 20, color: "text-muted", wrap: true },
          ),
        ]),
        ui.segmented({
          key: "settings-stream-preset",
          items: STREAM_PRESETS.map((item) => ({
            id: item.id,
            label: I18n.T(`settings.streamPreset.${item.id}`),
          })),
          value: preset,
          showLabels: true,
          onChange: (event) => {
            if (event.value) env.state.applyStreamPreset(event.value);
          },
        }),
      ]),
    );
    streamRows.push(
      ui.settingsRow(
        {
          id: "settings-stream-mode",
          title: I18n.T("settings.streamMode.title"),
          description: I18n.T("settings.streamMode.description"),
        },
        ui.select({
          key: "settings-stream-mode-select",
          value: settings.streamMode,
          options: [
            { value: "auto", label: I18n.T("settings.streamMode.auto") },
            { value: "mjpeg", label: I18n.T("settings.streamMode.mjpeg") },
            { value: "screencap", label: I18n.T("settings.streamMode.screencap") },
          ],
          onChange: (event) => {
            if (event.value === "auto" || event.value === "mjpeg" || event.value === "screencap") {
              env.state.updateSettings({ streamMode: event.value });
            }
          },
        }),
      ),
    );
    streamRows.push(
      ui.settingsRow(
        {
          id: "settings-fps",
          title: I18n.T("settings.fps.title"),
          description: I18n.T("settings.fps.description"),
        },
        ui.slider({
          key: "settings-fps-slider",
          value: settings.fps,
          min: 1,
          max: 30,
          step: 1,
          showValue: true,
          onChange: (event) => {
            const raw = typeof event.numberValue === "number" ? event.numberValue : Number(event.value);
            if (!Number.isFinite(raw)) return;
            env.state.updateSettings(
              { fps: Math.round(raw) },
              { commit: event.committed !== false },
            );
          },
        }),
      ),
    );
    const widthPresets = [360, 480, 540, 720, 1080];
    const widthValues = widthPresets.includes(settings.maxWidth)
      ? widthPresets
      : [...widthPresets, settings.maxWidth].sort((a, b) => a - b);
    streamRows.push(
      ui.settingsRow(
        {
          id: "settings-max-width",
          title: I18n.T("settings.maxWidth.title"),
          description: I18n.T("settings.maxWidth.description"),
        },
        ui.select({
          key: "settings-max-width-select",
          value: String(settings.maxWidth),
          options: widthValues.map((width) => ({
            value: String(width),
            label: I18n.T("settings.maxWidth.value", { width }),
          })),
          onChange: (event) => {
            const width = Number(event.value);
            if (Number.isFinite(width) && width > 0) {
              env.state.updateSettings({ maxWidth: width });
            }
          },
        }),
      ),
    );
    streamRows.push(
      ui.settingsRow(
        {
          id: "settings-headless",
          title: I18n.T("settings.headless.title"),
          description: I18n.T("settings.headless.description"),
        },
        ui.switch({
          key: "settings-headless-switch",
          label: I18n.T("settings.headless.title"),
          checked: settings.headless,
          onChange: (event) => env.state.updateSettings({ headless: event.checked === true }),
        }),
      ),
    );

    const panelRows = [];
    panelRows.push(
      ui.settingsRow(
        {
          id: "settings-auto-open",
          title: I18n.T("settings.autoOpen.title"),
          description: I18n.T("settings.autoOpen.description"),
        },
        ui.switch({
          key: "settings-auto-open-switch",
          label: I18n.T("settings.autoOpen.title"),
          checked: settings.autoOpen,
          onChange: (event) => env.state.updateSettings({ autoOpen: event.checked === true }),
        }),
      ),
    );
    panelRows.push(
      ui.settingsRow(
        {
          id: "settings-touch-trails",
          title: I18n.T("settings.touchTrails.title"),
          description: I18n.T("settings.touchTrails.description"),
        },
        ui.switch({
          key: "settings-touch-trails-switch",
          label: I18n.T("settings.touchTrails.title"),
          checked: settings.showTouchTrails,
          onChange: (event) =>
            env.state.updateSettings({ showTouchTrails: event.checked === true }),
        }),
      ),
    );
    panelRows.push(
      ui.settingsRow(
        {
          id: "settings-filmstrip",
          title: I18n.T("settings.filmstrip.title"),
          description: I18n.T("settings.filmstrip.description"),
        },
        ui.switch({
          key: "settings-filmstrip-switch",
          label: I18n.T("settings.filmstrip.title"),
          checked: settings.showFilmstrip,
          onChange: (event) =>
            env.state.updateSettings({ showFilmstrip: event.checked === true }),
        }),
      ),
    );

    return ui.col({ key: "android-panel-settings", w: "full", gap: 16 }, [
      ui.settingsList(
        { key: "settings-list-connection", title: I18n.T("settings.section.connection") },
        connectionRows,
      ),
      ui.settingsList(
        { key: "settings-list-stream", title: I18n.T("settings.section.streaming") },
        streamRows,
      ),
      ui.settingsList(
        { key: "settings-list-panel", title: I18n.T("settings.section.panel") },
        panelRows,
      ),
    ]);
  }

  function resetWireless() {
    dialogRev += 1;
    wirelessState.busy = false;
    wirelessState.error = "";
    wirelessState.message = "";
    wirelessState.services = [];
  }

  /**
   * Copies a changed ADB path from the settings store into its editor. Only a change of
   * the stored path itself does, so unsaved typing survives other settings changes.
   * @param {unknown} value
   */
  function syncSettings(value) {
    const record = value && typeof value === "object" ? /** @type {Record<string, any>} */ (value) : {};
    const next = typeof record.adbPath === "string" ? record.adbPath.trim() : "";
    if (next === syncedAdbPath) return;
    syncedAdbPath = next;
    if (String(env.editors.adbPath.Text() || "").trim() !== next) {
      env.editors.adbPath.SetText(next);
    }
  }

  function resetSnapshots() {
    dialogRev += 1;
    snapshotsState.loadedFor = "";
    snapshotsState.pendingKey = "";
    snapshotsState.loading = false;
    snapshotsState.busy = "";
    snapshotsState.error = "";
    snapshotsState.message = "";
    snapshotsState.confirmDelete = "";
    snapshotsState.snapshots = [];
  }

  function resetCustomFormFactor() {
    dialogRev += 1;
    formState.busy = false;
    formState.error = "";
  }

  /**
   * @param {View} view
   * @param {PopoverProps} props
   */
  function renderDevicePicker(view, props) {
    return require("./panel").renderDevicePicker(env, view, props);
  }

  return {
    renderDevicePicker,
    renderWireless,
    renderSnapshots,
    renderCustomFormFactor,
    renderSettings,
    openSnapshots,
    syncSettings,
    resetWireless,
    resetSnapshots,
    resetCustomFormFactor,
    onDismissWireless() {
      resetWireless();
    },
    onDismissSnapshots() {
      resetSnapshots();
    },
    onDismissCustomFormFactor() {
      resetCustomFormFactor();
    },
    dispose() {
      wirelessState.services = [];
      snapshotsState.snapshots = [];
    },
  };
}

module.exports = {
  createDialogs,
  settingsEntries,
};
