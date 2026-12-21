import { AsyncLocalStorage } from "node:async_hooks";
import * as fsSync from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import * as NodeModule from "node:module";
import { fileURLToPath } from "node:url";
import type { FakeAndroidEnv } from "./fake-adb.ts";
import type { PluginHost } from "./mock-opencode.ts";

const ModuleCtor: any = (NodeModule as any).default ?? NodeModule;

export const GUI_DIR = path.resolve(fileURLToPath(new URL("../../gui/", import.meta.url)));

export interface MockUiNode {
  type: string;
  props: Record<string, any>;
  children: MockUiNode[];
  text?: any;
}

function flattenChildren(children: any): MockUiNode[] {
  const out: MockUiNode[] = [];
  const add = (value: any) => {
    if (value === null || value === undefined || value === false) return;
    if (Array.isArray(value)) {
      for (const item of value) add(item);
      return;
    }
    if (typeof value === "string" || typeof value === "number") {
      out.push({ type: "text", props: {}, children: [], text: String(value) });
      return;
    }
    out.push(value);
  };
  add(children);
  return out;
}

export function createUiMock(): any {
  const node = (type: string, props?: any, children?: any): MockUiNode => ({
    type,
    props: props || {},
    children: flattenChildren(children),
  });
  return {
    row: (props?: any, children?: any) => node("row", props, children),
    col: (props?: any, children?: any) => node("col", props, children),
    box: (props?: any, children?: any) => node("box", props, children),
    frame: (props?: any, children?: any) => node("frame", props, children),
    text: (content: any, props?: any, extra?: any): MockUiNode => ({
      type: "text",
      props: { ...(props || {}), ...(extra || {}) },
      children: [],
      text: content,
    }),
    icon: (name: any, props?: any) => node("icon", { ...(props || {}), name }),
    iconButton: (props?: any) => node("iconButton", props),
    button: (props?: any) => node("button", props),
    pill: (props?: any) => node("pill", props),
    badge: (props?: any) => node("badge", props),
    tabs: (props?: any) => node("tabs", props),
    segmented: (props?: any) => node("segmented", props),
    field: (props?: any) => {
      // Like the real host: the "filter" variant only accepts a numeric size.
      if (props?.variant === "filter" && props.size !== undefined && typeof props.size !== "number") {
        throw new Error(`size must be a number, got ${typeof props.size}`);
      }
      return node("field", props);
    },
    switch: (props?: any) => node("switch", props),
    select: (props?: any) => node("select", props),
    slider: (props?: any) => node("slider", props),
    settingsRow: (props?: any, child?: any) => node("settingsRow", props, child),
    settingsList: (props?: any, children?: any) => node("settingsList", props, children),
    collapsible: (props?: any, children?: any) => node("collapsible", props, children),
    divider: (props?: any) => node("divider", props),
    spacer: (props?: any) => node("spacer", props),
    loader: (props?: any) => node("loader", props),
    shimmer: (content: any, props?: any): MockUiNode => ({
      type: "shimmer",
      props: props || {},
      children: [],
      text: content,
    }),
    image: (props?: any) => node("image", props),
    surface: (props?: any) => node("surface", props),
    canvas: (props?: any) => node("canvas", props),
    dialogHeader: (props?: any) => node("dialogHeader", props),
  };
}

export function walkUi(root: any, visit: (node: MockUiNode) => void): void {
  if (!root || typeof root !== "object") return;
  visit(root as MockUiNode);
  for (const child of (root as MockUiNode).children || []) walkUi(child, visit);
}

export function findAllUi(root: any, predicate: (node: MockUiNode) => boolean): MockUiNode[] {
  const out: MockUiNode[] = [];
  walkUi(root, (node) => {
    if (predicate(node)) out.push(node);
  });
  return out;
}

export function findByKey(root: any, key: string): MockUiNode | undefined {
  return findAllUi(root, (node) => node.props?.key === key)[0];
}

export function collectUiText(root: any): string {
  const parts: string[] = [];
  walkUi(root, (node) => {
    if (typeof node.text === "string") parts.push(node.text);
    if (typeof node.props?.text === "string") parts.push(node.props.text);
    if (typeof node.props?.label === "string") parts.push(node.props.label);
    if (typeof node.props?.title === "string") parts.push(node.props.title);
    if (typeof node.props?.description === "string") parts.push(node.props.description);
  });
  return parts.join("\n");
}

export function makeSignal(): any {
  const listeners = new Set<(...args: any[]) => void>();
  let version = 0;
  const signal: any = {
    Connect(callback: (...args: any[]) => void) {
      listeners.add(callback);
      return {
        get Connected() {
          return listeners.has(callback);
        },
        Disconnect() {
          listeners.delete(callback);
        },
      };
    },
    Once(callback: (...args: any[]) => void) {
      const connection = signal.Connect((...args: any[]) => {
        connection.Disconnect();
        callback(...args);
      });
      return connection;
    },
    Wait() {
      return new Promise((resolve) => {
        const connection = signal.Connect((...args: any[]) => {
          connection.Disconnect();
          resolve(args.length <= 1 ? args[0] : args);
        });
      });
    },
    Fire(...args: any[]) {
      version += 1;
      for (const listener of Array.from(listeners)) {
        try {
          listener(...args);
        } catch {
          // Signal listener failures are swallowed by the host.
        }
      }
    },
    Version() {
      return version;
    },
  };
  return signal;
}

export function makeEditor(initial = ""): any {
  let text = String(initial);
  let version = 0;
  let selection = { start: 0, stop: 0 };
  let focused = false;
  const changed = makeSignal();
  const submitted = makeSignal();
  const focusChanged = makeSignal();
  const keyPressed = makeSignal();
  return {
    Text: () => text,
    SetText(next: any) {
      text = String(next ?? "");
      version += 1;
      changed.Fire(text);
    },
    Version: () => version,
    Focus() {
      focused = true;
      focusChanged.Fire(true);
    },
    Blur() {
      focused = false;
      focusChanged.Fire(false);
    },
    SelectAll() {
      selection = { start: 0, stop: text.length };
    },
    Focused: () => focused,
    Selection: () => ({ ...selection }),
    SetSelection(start: number, stop: number) {
      selection = { start, stop };
    },
    SelectionUtf16: () => ({ ...selection }),
    SetSelectionUtf16(anchor: number, focus: number) {
      selection = { start: anchor, stop: focus };
      return true;
    },
    Insert(insert: string) {
      text = text.slice(0, selection.stop) + insert + text.slice(selection.stop);
      version += 1;
      changed.Fire(text);
    },
    Undo() {},
    Redo() {},
    Changed: changed,
    Submitted: submitted,
    FocusChanged: focusChanged,
    KeyPressed: keyPressed,
  };
}

function clonePlain<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => clonePlain(item)) as unknown as T;
  if (value && typeof value === "object") {
    return JSON.parse(JSON.stringify(value)) as T;
  }
  return value;
}

function makeGlobalStore(defaultValue: any): any {
  let value = clonePlain(defaultValue);
  let version = 0;
  const changed = makeSignal();
  return {
    Get: () => value,
    Set(next: any) {
      value = clonePlain(next);
      version += 1;
      changed.Fire(value);
    },
    Version: () => version,
    Changed: changed,
  };
}

function makeSessionStore(defaultValue: any): any {
  const values = new Map<string, any>();
  let version = 0;
  const changed = makeSignal();
  return {
    Get(sessionId: string) {
      return values.has(sessionId) ? values.get(sessionId) : clonePlain(defaultValue);
    },
    Set(sessionId: string, next: any) {
      values.set(sessionId, clonePlain(next));
      version += 1;
      changed.Fire(sessionId, values.get(sessionId));
    },
    Version: () => version,
    Changed: changed,
  };
}

export interface GuiHostOptions {
  env: FakeAndroidEnv;
  workspaceDir: string;
  pluginHost: PluginHost;
  sessionID: string;
}

export interface GuiHost {
  ctx: any;
  view: any;
  registrations: {
    panels: any[];
    commands: any[];
    menus: any[];
    titlebar: any[];
    composerPills: any[];
    popovers: any[];
    dialogs: any[];
    settingsPages: any[];
  };
  services: Record<string, any>;
  images: any;
  server: any;
  rpcCalls: Array<{ method: string; input: any; response: any }>;
  toasts: any[];
  dialogs: { opened: any[]; alerts: any[] };
  editors: Record<string, any>;
  signals: Record<string, any>;
  /**
   * The `@opencode/ui` mock the GUI modules load (one per host). Tests may
   * patch a member to simulate a host failure; restore it afterwards.
   */
  ui: any;
  loadPlugin(): { setup: (ctx: any) => void; half: any };
  restore(): void;
}

export function createGuiHost(opts: GuiHostOptions): GuiHost {
  const { env, workspaceDir, pluginHost, sessionID } = opts;
  const guiDir = GUI_DIR;
  const tempDir = path.join(env.rootDir, "gui-temp");
  const dataDir = path.join(env.rootDir, "gui-data");
  fsSync.mkdirSync(tempDir, { recursive: true });
  fsSync.mkdirSync(dataDir, { recursive: true });

  const registrations = {
    panels: [] as any[],
    commands: [] as any[],
    menus: [] as any[],
    titlebar: [] as any[],
    composerPills: [] as any[],
    popovers: [] as any[],
    dialogs: [] as any[],
    settingsPages: [] as any[],
  };

  const rpcCalls: Array<{ method: string; input: any; response: any }> = [];
  const serverEventSubs: Array<{ prefix: string; signal: any }> = [];
  pluginHost.onRpcEvent((event) => {
    for (const sub of serverEventSubs) {
      if (event.type.startsWith(sub.prefix)) {
        sub.signal.Fire({ type: event.type, data: event.data, serverId: "local" });
      }
    }
  });
  const serverConnected = makeSignal();
  const server = {
    async RpcAsync(rpcId: string, method: string, input?: any) {
      if (rpcId !== "android-panel") {
        throw new Error(`Unexpected RPC id: ${rpcId}`);
      }
      const response = await pluginHost.invokeRpc(method, input ?? {});
      rpcCalls.push({ method, input: input ?? {}, response });
      return response;
    },
    OnEvent(prefix: string) {
      const signal = makeSignal();
      serverEventSubs.push({ prefix, signal });
      return signal;
    },
    IsLocal: () => true,
    IsLive: () => true,
    CanWrite: () => true,
    Version: () => "1.0.0",
    EncodeUri: (text: string) => encodeURIComponent(text),
    RequestAsync: async () => ({ ok: false, status: 404, json: null, text: "" }),
    Resource: () => ({ status: "ready", data: null }),
    Invalidate: () => {},
    PairAsync: async () => null,
    Connected: serverConnected,
  };

  const servers = {
    List: () => [],
    Current: () => "local",
    Health: () => null,
    Connect: () => {},
    Endpoint: () => ({ url: "http://127.0.0.1:4096", sameMachine: true }),
    Changed: makeSignal(),
  };

  const sessionObj = { id: sessionID, directory: workspaceDir, title: "Test Session" };
  const sessions = {
    Get: (id: string) => (id === sessionID ? sessionObj : null),
    List: () => [sessionObj],
    Routed: () => sessionObj,
    Open: () => [sessionObj],
    SetOwner: () => {},
    Changed: makeSignal(),
    RoutedChanged: makeSignal(),
  };

  const toasts: any[] = [];
  const toast = {
    Show(spec: any) {
      toasts.push(spec);
      return { Close() {} };
    },
    Info(title: string, description?: string) {
      toasts.push({ variant: "default", title, description });
      return { Close() {} };
    },
    Success(title: string, description?: string) {
      toasts.push({ variant: "success", title, description });
      return { Close() {} };
    },
    Error(title: string, description?: string) {
      toasts.push({ variant: "error", title, description });
      return { Close() {} };
    },
  };

  let currentDialog: { id: string; data?: any } | null = null;
  const openedDialogs: any[] = [];
  const alerts: any[] = [];
  const dialog = {
    Open(id: string, data?: any) {
      currentDialog = { id, data };
      openedDialogs.push({ id, data });
    },
    Close() {
      currentDialog = null;
    },
    IsOpen(id: string) {
      return currentDialog?.id === id;
    },
    AnyOpen() {
      return currentDialog !== null;
    },
    ConfirmAsync: async () => true,
    AlertAsync: async (spec: any) => {
      alerts.push(spec);
    },
    PromptAsync: async () => "quick-snapshot",
    SelectAsync: async () => null,
  };

  const popover = {
    opened: [] as any[],
    current: null as any,
    Open(spec: any) {
      this.current = spec;
      this.opened.push(spec);
    },
    Toggle(spec: any) {
      this.current = this.current?.id === spec.id ? null : spec;
      this.opened.push(spec);
    },
    Close() {
      this.current = null;
    },
    IsOpen(id: string) {
      return this.current?.id === id;
    },
  };

  const menuCalls: any[] = [];
  const menu = {
    OpenAsync: async (spec: any) => {
      menuCalls.push(spec);
      return null;
    },
  };

  const openedPanels: any[] = [];
  const openedSettings: any[] = [];
  const layout = {
    OpenPanel(panelId: string, options?: any) {
      openedPanels.push({ panelId, options });
    },
    TogglePanel(panelId: string, options?: any) {
      openedPanels.push({ panelId, options });
    },
    ClosePanel: () => {},
    HidePanel: () => {},
    PanelState: () => "visible",
    SideWidth: () => 440,
    ResizeSide: () => {},
    SetPanelCompact: () => {},
    StoredPanels: () => [],
    ScrollGet: () => 0,
    ScrollSet: () => {},
    OpenSettings(pageId?: string) {
      openedSettings.push(pageId);
    },
    NewDraft: () => {},
    OpenDraft: () => {},
    OpenProject: () => {},
    Narrow: () => false,
    PanelSidebar: () => ({}),
    TogglePanelSidebar: () => {},
    MovePanelSidebar: () => {},
    OpenDrawerView: () => {},
    RegionOpen: () => true,
    RegionFocused: () => true,
    Focus: () => {},
  };

  const announcements: string[] = [];
  const visibilityChanged = makeSignal();
  const app = {
    Version: "1.0.0",
    Channel: "local",
    Platform: "linux",
    Locale: () => "en",
    Arg: () => null,
    LogsDir: () => null,
    DownloadsDir: () => null,
    ReducedMotion: () => false,
    Announce(message: string) {
      announcements.push(message);
    },
    LocaleChanged: makeSignal(),
    ReducedMotionChanged: makeSignal(),
    CliCommand: () => null,
    HostWindowCount: () => 1,
    PluginOptions: () => ({}),
    PluginDataDir: () => dataDir,
    TempDir: () => tempDir,
    ReadDataFileAsync: async (rel: string, options?: { temp?: boolean }) => {
      try {
        return fsSync.readFileSync(path.join(options?.temp ? tempDir : dataDir, rel), "utf8");
      } catch {
        return null;
      }
    },
    ReadDataBytesAsync: async () => null,
    WriteDataFileAsync: async (rel: string, content: any, options?: { temp?: boolean }) => {
      const target = path.join(options?.temp ? tempDir : dataDir, rel);
      fsSync.mkdirSync(path.dirname(target), { recursive: true });
      fsSync.writeFileSync(target, content);
      return { ok: true };
    },
    ListDataDirAsync: async () => [],
    DeleteDataFileAsync: async (rel: string, options?: { temp?: boolean }) => {
      try {
        fsSync.unlinkSync(path.join(options?.temp ? tempDir : dataDir, rel));
        return true;
      } catch {
        return false;
      }
    },
    SetBadge: () => {},
    BeforeQuit: makeSignal(),
    HostWindowClosed: makeSignal(),
    Route: () => ({ type: "session", sessionID }),
    RouteChanged: makeSignal(),
    VisibilityChanged: visibilityChanged,
  };

  const copiedTexts: string[] = [];
  const system = {
    CopyText(text: string) {
      copiedTexts.push(text);
    },
    ClipboardImageAsync: async () => null,
    ClipboardTextAsync: async () => null,
    OpenExternal: () => {},
    Reveal: () => {},
    Now: () => Date.now(),
    UtcOffset: () => 0,
    FreePort: () => null,
    RandomId: () => randomUUID(),
    OpenPath: () => true,
  };

  const attachments: any[] = [];
  const insertedTexts: string[] = [];
  let attachmentSeq = 0;
  const composer = {
    Active: () => true,
    Directory: () => workspaceDir,
    AttachFile(spec: any) {
      attachments.push({ kind: "file", ...spec });
      attachmentSeq += 1;
      return `att_${attachmentSeq}`;
    },
    AttachNote(spec: any) {
      attachments.push({ kind: "note", ...spec });
      attachmentSeq += 1;
      return `note_${attachmentSeq}`;
    },
    InsertText(text: string) {
      insertedTexts.push(text);
    },
    Focus: () => {},
    Text: () => "",
    SetText: () => {},
    Picker: () => null,
    PickerChanged: makeSignal(),
    TextChanged: makeSignal(),
    Focused: () => true,
    Composing: () => false,
    FocusChanged: makeSignal(),
    SetGhostText: () => {},
    ClearGhostText: () => {},
  };

  const catalog: Record<string, string> = JSON.parse(
    fsSync.readFileSync(path.join(guiDir, "locales", "en.json"), "utf8"),
  );
  const missingI18nKeys: string[] = [];
  const i18n = {
    T(key: string, args?: Record<string, any>) {
      if (!(key in catalog)) {
        missingI18nKeys.push(key);
        return key;
      }
      let text = catalog[key]!;
      if (args) {
        for (const [name, value] of Object.entries(args)) {
          text = text.split(`{{${name}}}`).join(String(value));
        }
      }
      return text;
    },
    Has: (key: string) => key in catalog,
    Locale: () => ({ id: "en", language: "en", direction: "ltr" }),
    Direction: () => "ltr",
    Plural: () => "other",
    Number: (value: number) => String(value),
    Date: (ms: number) => new Date(ms).toISOString(),
    RelativeTime: (value: number, unit: string) =>
      `${Math.abs(value)} ${unit}${Math.abs(value) === 1 ? "" : "s"} ${value < 0 ? "ago" : "from now"}`,
    RelativeDay: () => null,
    List: (items: string[]) => items.join(", "),
    Changed: makeSignal(),
  };

  const createdSurfaces: any[] = [];
  const updates: any[] = [];
  const encoded: any[] = [];
  const released: any[] = [];
  const imageStates = new Map<string, string>();
  const imageHandles = new Map<string, any>();
  let imageSeq = 0;
  const makeImageHandle = (kind: string, extra: Record<string, any> = {}) => {
    imageSeq += 1;
    const handle = { id: `img_${imageSeq}`, kind, released: false, ...extra };
    imageHandles.set(handle.id, handle);
    imageStates.set(handle.id, "loaded");
    return handle;
  };
  const images = {
    createdSurfaces,
    updates,
    encoded,
    released,
    handles: imageHandles,
    CreateSurface(width: number, height: number) {
      const handle = makeImageHandle("surface", { width, height });
      createdSurfaces.push(handle);
      return handle;
    },
    FromEncoded(data: Uint8Array | string) {
      const bytes = typeof data === "string" ? new Uint8Array(0) : data;
      const handle = makeImageHandle("encoded", { bytes });
      encoded.push({ handle, bytes });
      return handle;
    },
    UpdateEncodedAsync(image: any, bytes: Uint8Array | string) {
      if (!imageHandles.has(image?.id)) return Promise.resolve(false);
      const isUint8 = bytes instanceof Uint8Array;
      const copy = isUint8 ? new Uint8Array(bytes as Uint8Array) : new Uint8Array(0);
      updates.push({ image, surface: image, bytes: copy, isUint8 });
      imageStates.set(image.id, "loaded");
      return Promise.resolve(true);
    },
    State(image: any) {
      return {
        status: image && imageHandles.has(image.id) ? imageStates.get(image.id) : "failed",
      };
    },
    Release(image: any) {
      if (image) {
        image.released = true;
        released.push(image);
      }
    },
    Load: (src: string) => makeImageHandle("load", { src }),
    LoadWorkspace: () => null,
    VideoFailed: () => false,
    FromSvg: () => makeImageHandle("svg"),
    FromRgba: () => makeImageHandle("rgba"),
    UpdateRgba: () => true,
    UpdateRgbaRect: () => true,
  };

  const processService = {
    RunAsync: async () => ({
      ok: false,
      code: null,
      stdout: "",
      stderr: "",
      error: "not found",
      stdoutBuffer: new Uint8Array(0),
      stderrBuffer: new Uint8Array(0),
    }),
    Spawn: () => {
      throw new Error("Process.Spawn is unavailable in this mock");
    },
  };

  const globalStores = new Map<string, any>();
  const sessionStores = new Map<string, any>();
  const memoryStores = new Map<string, any>();
  const store = {
    Value(name: string, defaultValue: any) {
      if (!globalStores.has(name)) globalStores.set(name, makeGlobalStore(defaultValue));
      return globalStores.get(name);
    },
    SessionValue(name: string, defaultValue: any) {
      if (!sessionStores.has(name)) sessionStores.set(name, makeSessionStore(defaultValue));
      return sessionStores.get(name);
    },
    Memory(name: string, initial: any) {
      if (!memoryStores.has(name)) memoryStores.set(name, makeGlobalStore(initial));
      return memoryStores.get(name);
    },
  };

  const services: Record<string, any> = {
    I18n: i18n,
    Server: server,
    Servers: servers,
    Sessions: sessions,
    Process: processService,
    Store: store,
    Toast: toast,
    Popover: popover,
    Dialog: dialog,
    Menu: menu,
    Layout: layout,
    Commands: { Run: () => false, Keybind: () => null },
    App: app,
    System: system,
    Workspace: {},
    Composer: composer,
    Images: images,
    WebSocket: null,
  };

  const editors: Record<string, any> = {};
  const disposing = makeSignal();
  const focusChanged = makeSignal();
  const ctx: any = {
    id: "android-panel",
    half: "window",
    contract: "1.22",
    options: {},
    services,
    GetService(name: string) {
      return services[name] ?? null;
    },
    CreateSignal: () => makeSignal(),
    CreateEditor: (initial?: string) => makeEditor(initial),
    BindHotState: () => {},
    AddPanel: (spec: any) => {
      registrations.panels.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddCommand: (spec: any) => {
      registrations.commands.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddMenuItem: (spec: any) => {
      registrations.menus.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddTitlebarItem: (spec: any) => {
      registrations.titlebar.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddComposerPill: (spec: any) => {
      registrations.composerPills.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddPopover: (spec: any) => {
      registrations.popovers.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddDialog: (spec: any) => {
      registrations.dialogs.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddSettingsPage: (spec: any) => {
      registrations.settingsPages.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    Disposing: disposing,
    FocusChanged: focusChanged,
  };

  const view = {
    dark: false,
    reducedMotion: false,
    Memo: (_key: string, _version: any, build: () => any) => build(),
    Handler: (callback: any) => callback,
  };

  const restore = () => {};
  const uiMock = createUiMock();

  return {
    ctx,
    view,
    registrations,
    services,
    images,
    server,
    rpcCalls,
    toasts,
    dialogs: { opened: openedDialogs, alerts },
    editors,
    signals: { disposing, focusChanged, visibilityChanged, serverConnected },
    ui: uiMock,
    loadPlugin() {
      const req = createRequire(import.meta.url);
      const initPath = path.join(guiDir, "init.js");
      for (const key of Object.keys(req.cache)) {
        if (key.startsWith(guiDir + path.sep)) delete req.cache[key];
      }
      const originalLoad = ModuleCtor._load;
      let capturedSetup: ((ctx: any) => void) | null = null;
      ModuleCtor._load = function (request: string, parent: any, isMain: boolean) {
        if (request === "@opencode/plugin") {
          return {
            defineWindow(setup: (ctx: any) => void) {
              capturedSetup = setup;
              return { __pluginHalf: true };
            },
          };
        }
        if (request === "@opencode/ui") return uiMock;
        return originalLoad.call(this, request, parent, isMain);
      };
      let half: any;
      try {
        half = req(initPath);
      } finally {
        ModuleCtor._load = originalLoad;
      }
      const setup = capturedSetup as ((ctx: any) => void) | null;
      if (!setup) throw new Error("gui/init.js did not call plugin.defineWindow");
      setup(ctx);
      return { setup, half };
    },
    restore,
  };
}

export function installTaskGlobal(): () => void {
  const previous = (globalThis as any).task;
  const storage = new AsyncLocalStorage<any>();

  function makeHandle(cancelFn: () => void): any {
    const cancelers = new Set<() => void>();
    let cancelled = false;
    return {
      cancel() {
        if (cancelled) return;
        cancelled = true;
        cancelFn();
        for (const canceler of Array.from(cancelers)) {
          try {
            canceler();
          } catch {
            // ignore
          }
        }
        cancelers.clear();
      },
      get cancelled() {
        return cancelled;
      },
      _cancelers: cancelers,
    };
  }

  const task = {
    signal: new AbortController().signal,
    spawn(callback: (...args: any[]) => any, ...args: any[]) {
      const handle = makeHandle(() => {});
      storage.run(handle, () => {
        try {
          const result = callback(...args);
          if (result && typeof result.then === "function") {
            result.catch(() => {});
          }
        } catch {
          // ignore
        }
      });
      return handle;
    },
    defer(callback: (...args: any[]) => any, ...args: any[]) {
      let handle: any;
      const timer = setTimeout(() => {
        if (!handle?.cancelled) {
          try {
            callback(...args);
          } catch {
            // ignore
          }
        }
      }, 0);
      (timer as any).unref?.();
      handle = makeHandle(() => clearTimeout(timer));
      return handle;
    },
    delay(seconds: number, callback: (...args: any[]) => any, ...args: any[]) {
      let handle: any;
      const timer = setTimeout(
        () => {
          if (!handle?.cancelled) {
            try {
              callback(...args);
            } catch {
              // ignore
            }
          }
        },
        Math.max(0, Number(seconds) * 1000),
      );
      (timer as any).unref?.();
      handle = makeHandle(() => clearTimeout(timer));
      return handle;
    },
    wait(seconds = 0) {
      const ms = Math.max(0, Number(seconds) * 1000);
      return new Promise<number>((resolve) => {
        const current = storage.getStore();
        let settled = false;
        let timer: any = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          current?._cancelers?.delete(finish);
          resolve(ms / 1000);
        };
        timer = setTimeout(finish, ms);
        (timer as any).unref?.();
        current?._cancelers?.add(finish);
      });
    },
    cancel(handle: any) {
      handle?.cancel?.();
    },
  };
  (globalThis as any).task = task;
  return () => {
    if (previous === undefined) delete (globalThis as any).task;
    else (globalThis as any).task = previous;
  };
}
