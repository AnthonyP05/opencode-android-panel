import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@opencode/plugin/tui", () => ({ Plugin: { define: (plugin: any) => plugin } }));

import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import * as ts from "typescript";
import tuiPlugin from "../src/tui.tsx";
import { createFakeAndroidEnv, type FakeAndroidEnv } from "./helpers/fake-adb.ts";
import { createPluginHost, waitFor, type PluginHost } from "./helpers/mock-opencode.ts";
import {
  GUI_DIR,
  collectUiText,
  createGuiHost,
  findAllUi,
  findByKey,
  installTaskGlobal,
  makeSignal,
  walkUi,
  type GuiHost,
} from "./helpers/gui-host.ts";

const REPO_ROOT = path.resolve(GUI_DIR, "..");
const SERIAL = "SER123456";
const envs: FakeAndroidEnv[] = [];
const hosts: PluginHost[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

const SECRET_UI_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,2400]">
    <node index="0" text="Hello Android" resource-id="com.example.app:id/title" class="android.widget.TextView" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[80,200][1000,320]" />
    <node index="1" text="Continue" resource-id="com.example.app:id/continue" class="android.widget.Button" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[80,400][1000,560]" />
    <node index="2" text="supersecret" resource-id="com.example.app:id/password" class="android.widget.EditText" package="com.example.app" content-desc="Password" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="true" selected="false" bounds="[80,600][1000,760]" />
  </node>
</hierarchy>`;

async function waitForAsync(
  cond: () => Promise<boolean>,
  timeoutMs = 8000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (await cond()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    try {
      await cleanup?.();
    } catch {
      // ignore cleanup failures
    }
  }
  while (hosts.length > 0) {
    const host = hosts.pop();
    if (host) await host.dispose().catch(() => {});
  }
  while (envs.length > 0) {
    envs.pop()?.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Manifest validation and file limits
// ---------------------------------------------------------------------------

function parseSimpleToml(text: string): Record<string, any> {
  const root: Record<string, any> = {};
  let current: Record<string, any> = root;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[[") && line.endsWith("]]")) {
      const name = line.slice(2, -2).trim();
      if (!Array.isArray(root[name])) root[name] = [];
      const item: Record<string, any> = {};
      root[name].push(item);
      current = item;
      continue;
    }
    if (line.startsWith("[") && line.endsWith("]")) {
      const name = line.slice(1, -1).trim();
      const item: Record<string, any> = {};
      root[name] = item;
      current = item;
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) throw new Error(`Unsupported TOML line: ${line}`);
    const key = line.slice(0, eq).trim();
    const raw = line.slice(eq + 1).trim();
    let value: any;
    if (raw.startsWith('"')) value = JSON.parse(raw);
    else if (raw.startsWith("[")) value = JSON.parse(raw);
    else if (raw === "true") value = true;
    else if (raw === "false") value = false;
    else if (/^-?\d+$/.test(raw)) value = Number(raw);
    else value = raw;
    current[key] = value;
  }
  return root;
}

function validateJsonSchema(
  value: any,
  schema: any,
  at: string,
  errors: string[],
): void {
  if (!schema || typeof schema !== "object") return;
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      errors.push(`${at}: expected object`);
      return;
    }
    for (const required of schema.required ?? []) {
      if (!(required in value)) errors.push(`${at}: missing required "${required}"`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!schema.properties || !(key in schema.properties)) {
          errors.push(`${at}: unexpected property "${key}"`);
        }
      }
    }
    for (const [key, propSchema] of Object.entries(schema.properties ?? {})) {
      if (key in value) {
        validateJsonSchema(value[key], propSchema, `${at}.${key}`, errors);
      }
    }
    return;
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) {
      errors.push(`${at}: expected array`);
      return;
    }
    if (schema.uniqueItems === true && new Set(value.map((v: any) => JSON.stringify(v))).size !== value.length) {
      errors.push(`${at}: array items must be unique`);
    }
    for (let i = 0; i < value.length; i += 1) {
      validateJsonSchema(value[i], schema.items, `${at}[${i}]`, errors);
    }
    return;
  }
  if (schema.type === "string") {
    if (typeof value !== "string") {
      errors.push(`${at}: expected string`);
      return;
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${at}: "${value}" does not match ${schema.pattern}`);
    }
    if (schema.enum && !schema.enum.includes(value)) {
      errors.push(`${at}: "${value}" is not one of ${schema.enum.join(", ")}`);
    }
    return;
  }
  if (schema.type === "number" || schema.type === "integer") {
    if (typeof value !== "number") errors.push(`${at}: expected number`);
    return;
  }
  if (schema.type === "boolean") {
    if (typeof value !== "boolean") errors.push(`${at}: expected boolean`);
  }
}

describe("gui/plugin.toml manifest and package limits", () => {
  it("validates strictly against the contract 1.22 schema", async () => {
    const schema = JSON.parse(
      await fs.readFile(
        path.join(REPO_ROOT, "node_modules/@opencode/plugin/gui-experimental/plugin.schema.json"),
        "utf8",
      ),
    );
    const text = await fs.readFile(path.join(GUI_DIR, "plugin.toml"), "utf8");
    const manifest = parseSimpleToml(text);
    const errors: string[] = [];
    validateJsonSchema(manifest, schema, "plugin.toml", errors);
    expect(errors).toEqual([]);
    expect(manifest).toMatchObject({
      id: "android-panel",
      name: "Android Panel",
      contract: "1.22",
      entry: "init.js",
    });
    expect(manifest.capabilities).toEqual(
      expect.arrayContaining(["process", "network", "server-write"]),
    );
    expect(manifest.stores).toEqual(
      expect.arrayContaining([
        { name: "settings", scope: "global" },
        { name: "bridge-id", scope: "global" },
        { name: "panel-state", scope: "session" },
      ]),
    );
    await expect(fs.access(path.join(GUI_DIR, manifest.entry))).resolves.toBeUndefined();
  });

  it("stays within the GUI bundle file size and count limits", async () => {
    const files: Array<{ path: string; size: number }> = [];
    const walk = async (dir: string) => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile()) {
          const stat = await fs.stat(full);
          files.push({ path: full, size: stat.size });
        }
      }
    };
    await walk(GUI_DIR);
    expect(files.length).toBeLessThanOrEqual(512);
    let total = 0;
    for (const file of files) {
      expect(file.size, `${file.path} must be < 2 MiB`).toBeLessThan(2 * 1024 * 1024);
      total += file.size;
    }
    expect(total).toBeLessThan(16 * 1024 * 1024);
  });
});

// ---------------------------------------------------------------------------
// Static GUI contract audit
// ---------------------------------------------------------------------------

interface GuiSource {
  file: string;
  rel: string;
  source: string;
  sf: ts.SourceFile;
}

async function loadGuiSources(): Promise<GuiSource[]> {
  const out: GuiSource[] = [];
  const add = async (file: string) => {
    const source = await fs.readFile(file, "utf8");
    out.push({
      file,
      rel: path.relative(REPO_ROOT, file),
      source,
      sf: ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS),
    });
  };
  for (const entry of await fs.readdir(GUI_DIR, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".js")) {
      await add(path.join(GUI_DIR, entry.name));
    }
  }
  const sharedDir = path.join(GUI_DIR, "shared");
  for (const entry of await fs.readdir(sharedDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".js")) {
      await add(path.join(sharedDir, entry.name));
    }
  }
  return out;
}

function visitNodes(node: ts.Node, callback: (node: ts.Node) => void): void {
  callback(node);
  ts.forEachChild(node, (child) => visitNodes(child, callback));
}

function collectStringBranches(expr: ts.Expression | undefined): string[] {
  if (!expr) return [];
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return [expr.text];
  if (ts.isParenthesizedExpression(expr)) return collectStringBranches(expr.expression);
  if (ts.isConditionalExpression(expr)) {
    return [
      ...collectStringBranches(expr.whenTrue),
      ...collectStringBranches(expr.whenFalse),
    ];
  }
  if (
    ts.isBinaryExpression(expr) &&
    (expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      expr.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    return [
      ...collectStringBranches(expr.left),
      ...collectStringBranches(expr.right),
    ];
  }
  return [];
}

function isI18nCall(node: ts.CallExpression): boolean {
  const callee = node.expression;
  if (!ts.isPropertyAccessExpression(callee)) return false;
  if (callee.name.text !== "T") return false;
  const target = callee.expression;
  if (ts.isIdentifier(target)) return /I18n$/.test(target.text);
  if (ts.isPropertyAccessExpression(target)) return /I18n$/.test(target.name.text);
  return false;
}

describe("static GUI contract audit", () => {
  it("has zero missing I18n keys compared to gui/locales/en.json", async () => {
    const catalog = JSON.parse(
      await fs.readFile(path.join(GUI_DIR, "locales", "en.json"), "utf8"),
    ) as Record<string, string>;
    const keys = new Set(Object.keys(catalog));
    const sources = await loadGuiSources();
    const usedStatic = new Set<string>();
    const templates: Array<{ file: string; raw: string; regex: RegExp }> = [];
    const missing: string[] = [];

    for (const { rel, sf } of sources) {
      visitNodes(sf, (node) => {
        if (ts.isCallExpression(node) && isI18nCall(node)) {
          const arg = node.arguments[0];
          if (!arg) return;
          if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
            usedStatic.add(arg.text);
            if (!keys.has(arg.text)) missing.push(`${rel}: ${arg.text}`);
          } else if (ts.isTemplateExpression(arg)) {
            const parts: string[] = [arg.head.text];
            for (const span of arg.templateSpans) parts.push(span.literal.text);
            const pattern =
              "^" +
              parts
                .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
                .join(".+") +
              "$";
            templates.push({ file: rel, raw: arg.getText(sf), regex: new RegExp(pattern) });
          } else {
            for (const value of collectStringBranches(arg)) {
              usedStatic.add(value);
              if (!keys.has(value)) missing.push(`${rel}: ${value}`);
            }
          }
        }
        if (
          ts.isStringLiteral(node) &&
          /^action\.[A-Za-z]+$/.test(node.text)
        ) {
          usedStatic.add(node.text);
          if (!keys.has(node.text)) missing.push(`${rel}: ${node.text}`);
        }
        if (
          ts.isPropertyAssignment(node) &&
          ts.isIdentifier(node.name) &&
          (node.name.text === "nameKey" || node.name.text === "descKey") &&
          ts.isStringLiteral(node.initializer)
        ) {
          usedStatic.add(node.initializer.text);
          if (!keys.has(node.initializer.text)) {
            missing.push(`${rel}: ${node.initializer.text}`);
          }
        }
      });
    }

    expect(missing).toEqual([]);
    expect(usedStatic.size).toBeGreaterThan(80);
    for (const template of templates) {
      const matched = Array.from(keys).some((key) => template.regex.test(key));
      expect(matched, `${template.file}: no locale keys match ${template.raw}`).toBe(true);
    }
    for (const state of [
      "device",
      "offline",
      "unauthorized",
      "authorizing",
      "connecting",
      "recovery",
      "sideload",
      "bootloader",
      "no-permissions",
      "unknown",
    ]) {
      expect(keys.has(`device.state.${state}`), `device.state.${state}`).toBe(true);
    }
    for (const state of ["stopped", "running", "booting"]) {
      expect(keys.has(`devices.avds.state.${state}`)).toBe(true);
    }
    for (const variant of ["debug", "release", "profile", "unknown"]) {
      expect(keys.has(`apps.variant.${variant}`)).toBe(true);
    }
    for (const framework of ["gradle", "flutter", "reactNative", "unknown"]) {
      expect(keys.has(`apps.framework.${framework}`)).toBe(true);
    }
    for (const key of usedStatic) {
      expect(typeof catalog[key], `locale value for ${key}`).toBe("string");
      expect(catalog[key]!.length).toBeGreaterThan(0);
    }
  });

  it("only references verified built-in or shipped icons", async () => {
    const dts = await fs.readFile(
      path.join(REPO_ROOT, "node_modules/@opencode/plugin/gui-experimental/opencode.d.ts"),
      "utf8",
    );
    const match = /type BuiltinIconName =([\s\S]*?);/.exec(dts);
    expect(match).not.toBeNull();
    const builtin = new Set<string>(
      Array.from(match![1]!.matchAll(/"([^"]+)"/g)).map((m) => m[1]!),
    );
    expect(builtin.has("android-device")).toBe(false);
    const shipped = new Set(
      (await fs.readdir(path.join(GUI_DIR, "icons")))
        .filter((name) => name.endsWith(".svg"))
        .map((name) => name.slice(0, -4)),
    );
    const sources = await loadGuiSources();
    const icons = new Set<string>();

    for (const { sf } of sources) {
      visitNodes(sf, (node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === "ui" &&
          node.expression.name.text === "icon"
        ) {
          for (const value of collectStringBranches(node.arguments[0])) icons.add(value);
        }
        if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === "icon") {
          for (const value of collectStringBranches(node.initializer)) icons.add(value);
        }
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "pickerActionRow") {
          for (const value of collectStringBranches(node.arguments[3])) icons.add(value);
        }
      });
    }

    expect(icons.size).toBeGreaterThan(10);
    const invalid: string[] = [];
    for (const icon of icons) {
      if (!builtin.has(icon) && !shipped.has(icon)) invalid.push(icon);
    }
    expect(invalid).toEqual([]);
    expect(icons.has("android-device")).toBe(true);
    expect(icons.has("android-filmstrip")).toBe(true);
    expect(icons.has("outline-photo")).toBe(true);
    expect(icons.has("warning")).toBe(true);
  });

  it("uses no ui.hex or raw #RRGGBB color literals", async () => {
    const sources = await loadGuiSources();
    const offenders: string[] = [];
    for (const { rel, source } of sources) {
      if (/ui\s*\.\s*hex\s*\(/.test(source)) offenders.push(`${rel}: ui.hex`);
      if (/#[0-9a-fA-F]{3,8}\b/.test(source)) offenders.push(`${rel}: raw hex color`);
    }
    expect(offenders).toEqual([]);
  });

  it("uses no forbidden runtime globals, private fields, static blocks or ESM syntax", async () => {
    const forbidden = new Set(["Buffer", "process", "atob", "btoa", "TextEncoder", "TextDecoder"]);
    const sources = await loadGuiSources();
    const violations: string[] = [];
    for (const { rel, sf, source } of sources) {
      visitNodes(sf, (node) => {
        if (!ts.isIdentifier(node) || !forbidden.has(node.text)) return;
        const parent = node.parent;
        if (
          parent &&
          ((ts.isPropertyAccessExpression(parent) && parent.name === node) ||
            (ts.isPropertyAssignment(parent) && parent.name === node) ||
            (ts.isPropertyDeclaration(parent) && parent.name === node) ||
            (ts.isPropertySignature(parent) && parent.name === node) ||
            (ts.isMethodDeclaration(parent) && parent.name === node) ||
            (ts.isMethodSignature(parent) && parent.name === node))
        ) {
          return;
        }
        violations.push(`${rel}: forbidden global ${node.text}`);
      });
      if (/#[A-Za-z_]/.test(source)) violations.push(`${rel}: #private syntax`);
      if (/\bstatic\s*\{/.test(source)) violations.push(`${rel}: static block`);
      if (/^\s*(?:import|export)\b/m.test(source)) violations.push(`${rel}: ESM import/export`);
    }
    expect(violations).toEqual([]);
  });

  it("normalizes HandlerError shapes in gui/rpc.js", () => {
    const req = createRequire(import.meta.url);
    const rpc = req(path.join(GUI_DIR, "rpc.js"));
    const handlerError = {
      type: "android_error",
      message: "Agent access is disabled for this device",
      data: {
        code: "AGENT_ACCESS_REVOKED",
        message: "Agent access is disabled for this device",
        mayHaveExecuted: false,
        details: { deviceId: "d1" },
      },
    };
    const envelope = {
      ok: false,
      status: 400,
      json: { error: handlerError },
      text: JSON.stringify({ error: handlerError }),
    };
    const extracted = rpc.extractRpcError(envelope.json, envelope);
    expect(extracted.name).toBe("RpcError");
    expect(extracted.code).toBe("AGENT_ACCESS_REVOKED");
    expect(extracted.message).toBe("Agent access is disabled for this device");
    expect(extracted.details).toEqual({ deviceId: "d1" });
    expect(extracted.mayHaveExecuted).toBe(false);
    expect(() => rpc.unwrapRpcResponse(envelope)).toThrowError(
      expect.objectContaining({ code: "AGENT_ACCESS_REVOKED" }),
    );
    expect(rpc.unwrapRpcResponse({ ok: true, status: 200, json: { output: { attached: true } }, text: "" })).toEqual({
      attached: true,
    });
  });
});

// ---------------------------------------------------------------------------
// Live GUI ↔ real server integration
// ---------------------------------------------------------------------------

describe("live GUI ↔ real server integration", () => {
  it("loads gui/init.js, renders all tabs/settings, streams frames, sends human input, form factors and cleans up", async () => {
    const env = await createFakeAndroidEnv();
    envs.push(env);
    const workspace = path.join(env.rootDir, "workspace");
    await fs.mkdir(workspace, { recursive: true });
    env.createFakeApk(workspace, "app/build/outputs/apk/debug/app-debug.apk", {
      packageName: "com.example.gui",
      launchableActivity: "com.example.gui.MainActivity",
      versionName: "1.0.0",
      label: "GUI App",
      mtimeMs: Date.now(),
    });
    env.setState({
      devices: [
        {
          serial: SERIAL,
          kind: "physical",
          state: "device",
          model: "Pixel 8",
          manufacturer: "Google",
          androidRelease: "15",
          sdkInt: 35,
          abi: "arm64-v8a",
        },
      ],
      foreground: { packageName: "com.example.app", activity: ".MainActivity" },
      uiXml: SECRET_UI_XML,
      pngWidth: 108,
      pngHeight: 240,
      ffmpegIntervalMs: 20,
    });
    const pluginHost = await createPluginHost({
      env,
      workspaceDir: workspace,
      pluginOptions: {
        adbPath: env.adbPath,
        sdkPath: env.sdkRoot,
        emulatorPath: env.emulatorPath,
        avdmanagerPath: env.avdmanagerPath,
        aapt2Path: env.aapt2Path,
        ffmpegPath: env.ffmpegPath,
        stream: { width: 240, jpegQuality: 5, localMaxFps: 10 },
        emulator: { headless: true, gpu: ["auto"], bootTimeoutMs: 15_000 },
      },
    });
    hosts.push(pluginHost);
    const sessionID = "gui-session";
    const gui: GuiHost = createGuiHost({ env, workspaceDir: workspace, pluginHost, sessionID });
    const restoreTask = installTaskGlobal();
    cleanups.push(() => restoreTask());

    const loaded = gui.loadPlugin();
    expect(loaded.half).toEqual({ __pluginHalf: true });

    // Contributions registered.
    expect(gui.registrations.panels.map((spec) => spec.id)).toContain("main");
    const panelSpec = gui.registrations.panels.find((spec) => spec.id === "main")!;
    expect(panelSpec).toMatchObject({ icon: "android-device", width: 440 });
    expect(gui.registrations.commands.map((spec) => spec.id).sort()).toEqual(
      ["install-latest", "refresh", "screenshot", "settings", "toggle"].sort(),
    );
    expect(gui.registrations.menus.map((spec) => `${spec.menu}:${spec.id}`)).toEqual(
      expect.arrayContaining(["session.panel:android-panel", "composer.add:android-screenshot"]),
    );
    expect(gui.registrations.titlebar.map((spec) => spec.id)).toEqual(["android-status"]);
    expect(gui.registrations.composerPills.map((spec) => spec.id)).toEqual(["android-pill"]);
    expect(gui.registrations.popovers.map((spec) => spec.id)).toEqual(["device-picker"]);
    expect(gui.registrations.dialogs.map((spec) => spec.id).sort()).toEqual(
      ["custom-form-factor", "snapshots", "wireless-adb"].sort(),
    );
    const settingsPage = gui.registrations.settingsPages.find(
      (spec) => spec.id === "android-panel",
    )!;
    expect(settingsPage).toBeTruthy();
    expect(settingsPage.entries).toHaveLength(10);

    const panelProps = {
      sessionId: sessionID,
      directory: workspace,
      active: true,
      placement: "side" as const,
      width: 420,
      height: 800,
    };
    const renderPanel = () => panelSpec.render(gui.view, panelProps);
    const switchTab = (mode: string) => {
      const tree = renderPanel();
      const tabs = findAllUi(tree, (node) => node.type === "tabs")[0];
      expect(tabs, "tabs node").toBeTruthy();
      tabs!.props.onChange({ value: mode });
    };

    let tree = renderPanel();
    expect(tree).toBeTruthy();
    const tabs = findAllUi(tree, (node) => node.type === "tabs")[0];
    expect(tabs.props.items.map((item: any) => item.id)).toEqual([
      "screen",
      "apps",
      "logs",
      "devices",
    ]);
    expect(collectUiText(tree)).toContain("No device attached");

    // Wait for the GUI's initial state/devices RPC refresh.
    await waitFor(
      () =>
        gui.rpcCalls.some((call) => call.method === "state") &&
        gui.rpcCalls.some((call) => call.method === "devices"),
      8000,
      "initial GUI refresh RPCs",
    );

    // Open the device picker, wait for the device list, and attach through the real RPC.
    const popoverSpec = gui.registrations.popovers.find((spec) => spec.id === "device-picker")!;
    let pickerTree: any = null;
    await waitForAsync(async () => {
      pickerTree = popoverSpec.render(gui.view, { data: { sessionId: sessionID } });
      return collectUiText(pickerTree).includes("Pixel 8");
    }, 8000, "device picker populated");
    const deviceRow = findAllUi(
      pickerTree,
      (node) =>
        typeof node.props?.key === "string" &&
        node.props.key.startsWith("picker-device-") &&
        typeof node.props.onPress === "function",
    )[0];
    expect(deviceRow, "device picker row").toBeTruthy();
    deviceRow!.props.onPress();
    await waitForAsync(async () => {
      const state = await pluginHost.callRpc("state", { sessionID });
      return (
        state.attached === true &&
        state.device?.serial === SERIAL &&
        gui.rpcCalls.some((call) => call.method === "attach" && call.response.ok)
      );
    }, 8000, "GUI attach through real RPC");

    // Wait for the live stream frame into Images.UpdateEncodedAsync.
    await waitFor(() => gui.images.updates.length > 0, 12000, "live frame update");
    const update = gui.images.updates[0];
    expect(update.isUint8).toBe(true);
    expect(update.bytes).toBeInstanceOf(Uint8Array);
    expect(update.bytes.length).toBeGreaterThan(0);
    expect(update.surface.width).toBeGreaterThan(0);
    expect(update.surface.height).toBeGreaterThan(0);
    const isJpeg = update.bytes[0] === 0xff && update.bytes[1] === 0xd8;
    const isPng = update.bytes[0] === 0x89 && update.bytes[1] === 0x50;
    expect(isJpeg || isPng).toBe(true);
    expect(gui.rpcCalls.some((call) => call.method === "getFrame")).toBe(true);
    await waitForAsync(async () => {
      const rendered = renderPanel();
      const surface = findByKey(rendered, "android-surface");
      return Boolean(surface && surface.props.image);
    }, 5000, "surface image bound in panel");

    // Human tap, swipe and key through the surface handlers and the real server RPC.
    tree = renderPanel();
    let surfaceNode = findByKey(tree, "android-surface")!;
    expect(surfaceNode.props.onPointerDown).toBeTypeOf("function");
    expect(surfaceNode.props.onPointerUp).toBeTypeOf("function");
    expect(surfaceNode.props.onKeyDown).toBeTypeOf("function");

    surfaceNode.props.onPointerDown({ nx: 0.5, ny: 0.5, button: "left", inside: true });
    surfaceNode.props.onPointerUp({ nx: 0.5, ny: 0.5, button: "left", inside: true });
    await waitFor(
      () =>
        gui.rpcCalls.some(
          (call) => call.method === "action" && call.input?.kind === "tap" && call.response.ok,
        ),
      8000,
      "human tap RPC",
    );
    const tapCall = gui.rpcCalls.find(
      (call) => call.method === "action" && call.input?.kind === "tap",
    )!;
    expect(tapCall.input).toMatchObject({ sessionID, kind: "tap", x: 540, y: 1200 });
    expect(
      env.getLog().some((entry) => entry.args.join(" ").includes("shell input tap 540 1200")),
    ).toBe(true);

    surfaceNode = findByKey(renderPanel(), "android-surface")!;
    surfaceNode.props.onPointerDown({ nx: 0.2, ny: 0.3, button: "left", inside: true });
    surfaceNode.props.onPointerUp({ nx: 0.8, ny: 0.7, button: "left", inside: true });
    await waitFor(
      () =>
        gui.rpcCalls.some(
          (call) => call.method === "action" && call.input?.kind === "swipe" && call.response.ok,
        ),
      8000,
      "human swipe RPC",
    );
    const swipeCall = gui.rpcCalls.find(
      (call) => call.method === "action" && call.input?.kind === "swipe",
    )!;
    expect(swipeCall.input).toMatchObject({
      sessionID,
      kind: "swipe",
      x1: 216,
      y1: 720,
      x2: 864,
      y2: 1680,
    });
    expect(
      env
        .getLog()
        .some((entry) => entry.args.join(" ").includes("shell input swipe 216 720 864 1680")),
    ).toBe(true);

    surfaceNode = findByKey(renderPanel(), "android-surface")!;
    surfaceNode.props.onKeyDown({ kind: "key-down", key: "Backspace" });
    await waitFor(
      () =>
        gui.rpcCalls.some(
          (call) => call.method === "action" && call.input?.kind === "key" && call.response.ok,
        ),
      8000,
      "human key RPC",
    );
    expect(
      env.getLog().some((entry) => entry.args.join(" ").includes("shell input keyevent 67")),
    ).toBe(true);

    // Touch trails render on the canvas while recent.
    tree = renderPanel();
    const trailCanvas = findByKey(tree, "android-trails");
    expect(trailCanvas, "touch trail canvas").toBeTruthy();
    expect(Array.isArray(trailCanvas!.props.shapes)).toBe(true);
    expect(trailCanvas!.props.shapes.length).toBeGreaterThan(0);

    // Switch form factor through the real server RPC via the Devices tab.
    switchTab("devices");
    tree = renderPanel();
    expect(collectUiText(tree)).toContain("Form factor");
    const foldableRow = findByKey(tree, "ff-foldable-unfolded")!;
    expect(foldableRow.props.onPress).toBeTypeOf("function");
    foldableRow.props.onPress();
    await waitForAsync(async () => {
      const state = await pluginHost.callRpc("state", { sessionID });
      return (
        state.activeFormFactor === "foldable-unfolded" &&
        state.device.metadata.display.width === 1856 &&
        gui.rpcCalls.some(
          (call) =>
            call.method === "formFactor" &&
            call.input?.preset === "foldable-unfolded" &&
            call.response.ok,
        )
      );
    }, 8000, "foldable-unfolded form factor");

    // Custom form factor dialog (GUI omits the preset field and sends custom dimensions).
    tree = renderPanel();
    const customRow = findByKey(tree, "ff-custom")!;
    customRow.props.onPress();
    expect(gui.dialogs.opened.some((entry) => entry.id === "custom-form-factor")).toBe(true);
    const customDialog = gui.registrations.dialogs.find(
      (spec) => spec.id === "custom-form-factor",
    )!;
    const dialogTree = customDialog.render(gui.view, { data: { sessionId: sessionID } });
    findByKey(dialogTree, "custom-width-field")!.props.editor.SetText("800");
    findByKey(dialogTree, "custom-height-field")!.props.editor.SetText("1280");
    findByKey(dialogTree, "custom-density-field")!.props.editor.SetText("280");
    const applyButton = findByKey(dialogTree, "custom-ff-apply")!;
    applyButton.props.onPress();
    await waitForAsync(async () => {
      const state = await pluginHost.callRpc("state", { sessionID });
      return (
        state.activeFormFactor === "custom" &&
        state.device.metadata.display.width === 800 &&
        state.device.metadata.display.height === 1280 &&
        state.device.metadata.display.density === 280 &&
        gui.rpcCalls.some(
          (call) =>
            call.method === "formFactor" &&
            call.input?.width === 800 &&
            call.input?.height === 1280 &&
            call.response.ok,
        )
      );
    }, 8000, "custom form factor");
    const customCall = gui.rpcCalls.find(
      (call) =>
        call.method === "formFactor" &&
        call.input?.width === 800 &&
        call.input?.height === 1280,
    );
    expect(customCall).toBeTruthy();
    expect(customCall!.input.preset).toBeUndefined();

    // Reset to native.
    tree = renderPanel();
    findByKey(tree, "ff-native")!.props.onPress();
    await waitForAsync(async () => {
      const state = await pluginHost.callRpc("state", { sessionID });
      return (
        state.activeFormFactor === "native" &&
        state.device.metadata.display.width === 1080 &&
        gui.rpcCalls.some(
          (call) =>
            call.method === "formFactor" &&
            call.input?.preset === "native" &&
            call.response.ok,
        )
      );
    }, 8000, "native form factor");

    // Apps tab lists workspace APKs via the real RPC.
    switchTab("apps");
    await waitForAsync(async () => {
      const rendered = renderPanel();
      const text = collectUiText(rendered);
      return (
        text.includes("Workspace APKs") &&
        text.includes("app/build/outputs/apk/debug/app-debug.apk") &&
        gui.rpcCalls.some(
          (call) =>
            call.method === "apk" && call.input?.action === "list" && call.response.ok,
        )
      );
    }, 8000, "apps tab rendered with workspace APKs");

    // Logs tab lists logcat entries via the real RPC.
    switchTab("logs");
    await waitForAsync(async () => {
      const rendered = renderPanel();
      const text = collectUiText(rendered);
      return (
        text.includes("Slow frame detected") &&
        gui.rpcCalls.some(
          (call) =>
            call.method === "logcat" && call.input?.action === "recent" && call.response.ok,
        )
      );
    }, 8000, "logs tab rendered with logcat");

    // Filmstrip tray renders entries with decoded images.
    switchTab("screen");
    tree = renderPanel();
    const filmstripButton = findByKey(tree, `android-filmstrip-${sessionID}`)!;
    filmstripButton.props.onPress();
    await waitForAsync(async () => {
      const rendered = renderPanel();
      const tray = findByKey(rendered, "android-filmstrip-tray");
      if (!tray) return false;
      return JSON.stringify(tray).includes("film_");
    }, 8000, "filmstrip tray rendered");
    expect(gui.images.encoded.length).toBeGreaterThan(0);

    // Crash banner renders from the live crash event/state.
    switchTab("screen");
    await waitForAsync(async () => {
      const rendered = renderPanel();
      return Boolean(findByKey(rendered, "android-crash-strip"));
    }, 8000, "crash banner rendered");
    tree = renderPanel();
    const crashStrip = findByKey(tree, "android-crash-strip")!;
    expect(collectUiText(crashStrip)).toContain("com.example.app");
    expect(collectUiText(crashStrip)).toContain("IllegalStateException");

    // Settings page renders every declared entry id.
    const settingsTree = settingsPage.render(gui.view, { target: undefined });
    const renderedRowIds = findAllUi(
      settingsTree,
      (node) => node.type === "settingsRow" && typeof node.props?.id === "string",
    ).map((node) => node.props.id as string);
    const declaredIds = settingsPage.entries.map((entry: any) => entry.id);
    expect(renderedRowIds.slice().sort()).toEqual(declaredIds.slice().sort());
    expect(new Set(renderedRowIds).size).toBe(declaredIds.length);

    // Disposing stops the stream and releases image handles.
    gui.signals.disposing.Fire("quit");
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(gui.images.released.length).toBeGreaterThan(0);
    const framesAfterDispose = gui.rpcCalls.filter((call) => call.method === "getFrame").length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(gui.rpcCalls.filter((call) => call.method === "getFrame").length).toBe(
      framesAfterDispose,
    );
    expect(gui.services.I18n.T("panel.title")).toBe("Android");
  });
});

// ---------------------------------------------------------------------------
// TUI wired to the real server RPC handlers
// ---------------------------------------------------------------------------

describe("TUI wired to the real server RPC handlers", () => {
  it("drives attach, screenshot, form factor, install, crash, logcat, events and footer slot", async () => {
    const env = await createFakeAndroidEnv();
    envs.push(env);
    const workspace = path.join(env.rootDir, "workspace");
    await fs.mkdir(workspace, { recursive: true });
    env.createFakeApk(workspace, "app/build/outputs/apk/debug/app-debug.apk", {
      packageName: "com.example.tui",
      launchableActivity: "com.example.tui.MainActivity",
      versionName: "4.5.6",
      label: "TUI App",
      mtimeMs: Date.now(),
    });
    env.setState({
      devices: [
        {
          serial: SERIAL,
          kind: "physical",
          state: "device",
          model: "Pixel 8",
          manufacturer: "Google",
          androidRelease: "15",
          sdkInt: 35,
          abi: "arm64-v8a",
        },
      ],
      foreground: { packageName: "com.example.app", activity: ".MainActivity" },
      uiXml: SECRET_UI_XML,
      pngWidth: 108,
      pngHeight: 240,
    });
    const pluginHost = await createPluginHost({
      env,
      workspaceDir: workspace,
      pluginOptions: {
        adbPath: env.adbPath,
        sdkPath: env.sdkRoot,
        emulatorPath: env.emulatorPath,
        avdmanagerPath: env.avdmanagerPath,
        aapt2Path: env.aapt2Path,
        ffmpegPath: env.ffmpegPath,
        emulator: { headless: true, gpu: ["auto"], bootTimeoutMs: 15_000 },
      },
    });
    hosts.push(pluginHost);
    const sessionID = "tui-session";

    const toasts: any[] = [];
    const alerts: any[] = [];
    const selectQueue: Array<(options: any) => any> = [];
    const eventHandlers = new Map<string, Set<(event: any) => void>>();
    pluginHost.onRpcEvent((event) => {
      const name = event.type.replace(/^rpc\.android-panel\./, "");
      for (const handler of Array.from(eventHandlers.get(name) ?? [])) {
        try {
          handler(event);
        } catch {
          // ignore
        }
      }
    });
    const rpcClient: any = {};
    for (const method of Object.keys(pluginHost.rpcDefinition.methods)) {
      rpcClient[method] = (input?: any) => pluginHost.callRpc(method, input ?? {});
    }
    rpcClient.events = {
      on(name: string, handler: (event: any) => void) {
        const set = eventHandlers.get(name) ?? new Set();
        set.add(handler);
        eventHandlers.set(name, set);
        return () => {
          set.delete(handler);
        };
      },
    };
    const state: any = {
      attachedName: "",
      deviceCount: 0,
      crashCount: 0,
      activeFormFactor: "native",
      busy: false,
      lastSessionID: "",
    };
    const commands = new Map<string, any>();
    let slotSpec: any = null;
    const ctx: any = {
      options: {},
      location: { directory: workspace },
      app: { version: "1.0.0", channel: "local" },
      renderer: {},
      client: {
        rpc(definition: any) {
          expect(definition.id).toBe("android-panel");
          return rpcClient;
        },
      },
      data: {},
      attention: {},
      theme: {
        text: {
          primary: "#fff",
          muted: "#888",
          warning: "#ff0",
          error: "#f00",
          success: "#0f0",
        },
      },
      themeMode: "dark",
      markdown: {},
      keymap: {
        layer(factory: () => any) {
          const layer = factory();
          for (const command of layer.commands ?? []) commands.set(command.id, command);
        },
      },
      storage: {
        memory(_key: string, options: { initial: any }) {
          return [
            state,
            (mutation: (draft: any) => void) => {
              mutation(state);
            },
          ];
        },
      },
      ui: {
        router: {
          current: () => ({ type: "session", sessionID }),
        },
        toast: {
          show(spec: any) {
            toasts.push(spec);
          },
        },
        dialog: {
          async select(options: any) {
            const picker = selectQueue.shift();
            return picker ? picker(options) : undefined;
          },
          async alert(options: any) {
            alerts.push(options);
          },
          async confirm() {
            return true;
          },
          async prompt() {
            return undefined;
          },
        },
        slot(spec: any) {
          slotSpec = spec;
          return () => {
            slotSpec = null;
          };
        },
      },
    };

    const dispose: any = tuiPlugin.setup(ctx);
    cleanups.push(() => {
      if (typeof dispose === "function") dispose();
    });
    expect(commands.has("android.menu")).toBe(true);
    expect(commands.has("android.devices")).toBe(true);
    expect(commands.has("android.screenshot")).toBe(true);
    expect(commands.has("android.install")).toBe(true);
    expect(commands.has("android.form-factor")).toBe(true);
    expect(commands.has("android.crash")).toBe(true);
    expect(slotSpec).toBeTruthy();

    // Attach via the dialog + real attach RPC.
    selectQueue.push((options: any) =>
      options.options.find(
        (option: any) => option.value?.kind === "device" && option.value?.serial === SERIAL,
      )?.value,
    );
    await commands.get("android.devices").run();
    expect(state.attachedName).toBe("Pixel 8");
    expect(state.deviceCount).toBeGreaterThanOrEqual(1);
    expect((await pluginHost.callRpc("state", { sessionID })).attached).toBe(true);

    // Screenshot command captures through the real RPC and reports filmstrip count.
    await commands.get("android.screenshot").run();
    const shotToast = toasts.find((toast) => toast.title === "Screenshot captured");
    expect(shotToast).toBeTruthy();
    expect(shotToast.message).toContain("108×240");
    expect(shotToast.message).toContain("filmstrip");
    expect((await pluginHost.callRpc("state", { sessionID })).filmstripCount).toBeGreaterThanOrEqual(
      1,
    );

    // Form factor commands update state via real RPC.
    selectQueue.push(() => "foldable-unfolded");
    await commands.get("android.form-factor").run();
    expect(state.activeFormFactor).toBe("foldable-unfolded");
    let serverState = await pluginHost.callRpc("state", { sessionID });
    expect(serverState.activeFormFactor).toBe("foldable-unfolded");
    expect(serverState.device.metadata.display).toMatchObject({ width: 1856, height: 2160 });
    selectQueue.push(() => "native");
    await commands.get("android.form-factor").run();
    expect(state.activeFormFactor).toBe("native");
    serverState = await pluginHost.callRpc("state", { sessionID });
    expect(serverState.activeFormFactor).toBe("native");
    expect(serverState.device.metadata.display).toMatchObject({ width: 1080, height: 2400 });

    // Install command picks the latest APK and launches it.
    selectQueue.push((options: any) =>
      options.options.find((option: any) => option.value?.kind === "latest")?.value,
    );
    await commands.get("android.install").run();
    const installToast = toasts.find((toast) => toast.title === "APK installed");
    expect(installToast).toBeTruthy();
    expect(installToast.message).toContain("com.example.tui");
    expect(installToast.message).toContain("launched");
    expect(env.getState().installedPackages).toContain("com.example.tui");

    // Crash event updates TUI state, toast and footer slot.
    await waitFor(
      () => toasts.some((toast) => String(toast.title).startsWith("Android crash:")),
      8000,
      "TUI crash event toast",
    );
    expect(state.crashCount).toBeGreaterThanOrEqual(1);
    await commands.get("android.crash").run();
    const crashAlert = alerts.find((alert) => String(alert.title).startsWith("Android Crash:"));
    expect(crashAlert).toBeTruthy();
    expect(crashAlert.message).toContain("IllegalStateException");
    expect(crashAlert.message).toContain("MainActivity.onCreate");

    // Recent logcat via the menu dialog.
    selectQueue.push(() => "logcat");
    await commands.get("android.menu").run();
    const logAlert = alerts.find((alert) => alert.title === "Android: Recent Logcat");
    expect(logAlert).toBeTruthy();
    expect(logAlert.message).toContain("Slow frame detected");

    // Footer slot renders the attached device and crash badge.
    const previousReact = (globalThis as any).React;
    (globalThis as any).React = {
      createElement(type: any, props: any, ...children: any[]) {
        return { type, props: props ?? {}, children };
      },
    };
    try {
      const element = slotSpec.render();
      const text = JSON.stringify(element);
      expect(text).toContain("Pixel 8");
      expect(text).toContain("[CRASH]");
    } finally {
      if (previousReact === undefined) delete (globalThis as any).React;
      else (globalThis as any).React = previousReact;
    }
  });
});

// ---------------------------------------------------------------------------
// gui/local-adb.js bridge command compatibility
// ---------------------------------------------------------------------------

describe("gui/local-adb.js bridge command compatibility", () => {
  it("executes shell, logcat.clear, clear+type, rotate orientation and AVD delete bridge ops", async () => {
    const req = createRequire(import.meta.url);
    const { createLocalAdb } = req(path.join(GUI_DIR, "local-adb.js"));
    const restoreTask = installTaskGlobal();
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "android-panel-local-adb-"));
    const calls: Array<{ program: string; args: string[] }> = [];
    const result = (stdout = "ok\n", ok = true) => ({
      ok,
      code: ok ? 0 : 1,
      stdout,
      stderr: "",
      stdoutBuffer: Buffer.from(stdout),
      stderrBuffer: Buffer.alloc(0),
      timedOut: false,
      aborted: false,
    });
    const env = {
      I18n: { T: (key: string) => key },
      App: {
        Platform: "linux",
        TempDir: () => tempDir,
        WriteDataFileAsync: async () => ({ ok: true }),
        DeleteDataFileAsync: async () => true,
      },
      Process: {
        RunAsync: async (spec: { program: string; args?: string[] }) => {
          const args = spec.args ?? [];
          calls.push({ program: spec.program, args });
          if (spec.program === "adb" && args[0] === "version") {
            return result("Android Debug Bridge version 1.0.41\n");
          }
          if (spec.program === "emulator" && args.includes("-version")) {
            return result("Android emulator version 35.2.10.0\n");
          }
          if (spec.program === "ffmpeg" && args.includes("-version")) {
            return result("ffmpeg version 7.1\n");
          }
          if (args.includes("devices")) {
            return result("List of devices attached\nSER\tdevice\n");
          }
          if (args.includes("wm") && args.includes("size")) {
            return result("Physical size: 1080x2400\n");
          }
          if (args.includes("wm") && args.includes("density")) {
            return result("Physical density: 420\n");
          }
          if (args.includes("settings") && args.includes("get")) {
            return result("0\n");
          }
          if (args.includes("getprop")) {
            return result("Pixel 8\n");
          }
          return result();
        },
      },
      Store: {
        Value: () => {
          let value = "bridge-local";
          return {
            Get: () => value,
            Set: (next: string) => {
              value = next;
            },
          };
        },
      },
      System: { RandomId: () => "bridge-local", Now: () => Date.now() },
      Server: {},
      Servers: {},
      Sessions: {},
      rpc: async () => ({}),
      isLocalServer: () => false,
      getSettings: () => ({ adbPath: "", streamMode: "auto" }),
      getSessionIds: () => ["s1"],
      onLocalChange: () => {},
    };
    let localAdb: any = null;
    try {
      localAdb = createLocalAdb(env);
      await localAdb.refreshTools(true);
      expect(localAdb.tools().adb.runnable).toBe(true);

      const shellOutcome = await localAdb.executeBridgeCommand({
        commandId: "cmd_1",
        sessionID: "s1",
        deviceSerial: "SER",
        op: "shell",
        args: { command: "getprop", args: ["ro.product.model"] },
        deadlineMs: 2000,
      });
      expect(shellOutcome).toMatchObject({ ok: true, result: { output: "Pixel 8\n" } });
      expect(
        calls.some(
          (call) =>
            call.program === "adb" &&
            call.args.join(" ") === "-s SER shell getprop ro.product.model",
        ),
      ).toBe(true);

      const blockedShell = await localAdb.executeBridgeCommand({
        commandId: "cmd_2",
        sessionID: "s1",
        deviceSerial: "SER",
        op: "shell",
        args: { command: "rm", args: ["-rf", "/data"] },
        deadlineMs: 2000,
      });
      expect(blockedShell.ok).toBe(false);
      expect(blockedShell.error.code).toBe("INVALID_ARGUMENT");

      const clearOutcome = await localAdb.executeBridgeCommand({
        commandId: "cmd_3",
        sessionID: "s1",
        deviceSerial: "SER",
        op: "logcat.clear",
        args: {},
        deadlineMs: 2000,
      });
      expect(clearOutcome).toMatchObject({ ok: true, result: { ok: true } });
      expect(
        calls.some(
          (call) =>
            call.program === "adb" &&
            call.args.join(" ") === "-s SER logcat -b all -c",
        ),
      ).toBe(true);

      const typeOutcome = await localAdb.executeBridgeCommand({
        commandId: "cmd_4",
        sessionID: "s1",
        deviceSerial: "SER",
        op: "type",
        args: { text: "hello", clear: true },
        deadlineMs: 2000,
      });
      expect(typeOutcome.ok).toBe(true);
      expect(
        calls.some(
          (call) =>
            call.program === "adb" &&
            call.args.join(" ") === "-s SER shell input keycombination 113 29",
        ),
      ).toBe(true);
      expect(
        calls.some(
          (call) =>
            call.program === "adb" &&
            call.args.join(" ") === "-s SER shell input keyevent 67",
        ),
      ).toBe(true);
      expect(
        calls.some(
          (call) =>
            call.program === "adb" &&
            call.args.join(" ") === "-s SER shell input text hello",
        ),
      ).toBe(true);

      const rotateOutcome = await localAdb.executeBridgeCommand({
        commandId: "cmd_5",
        sessionID: "s1",
        deviceSerial: "SER",
        op: "rotate",
        args: { orientation: "landscape" },
        deadlineMs: 2000,
      });
      expect(rotateOutcome.ok).toBe(true);
      expect(
        calls.some(
          (call) =>
            call.program === "adb" &&
            call.args.join(" ") === "-s SER shell wm user-rotation lock 1",
        ),
      ).toBe(true);

      const deleteOutcome = await localAdb.executeBridgeCommand({
        commandId: "cmd_6",
        sessionID: "s1",
        deviceSerial: "SER",
        op: "avd.delete",
        args: { name: "Pixel_8_API_35", confirm: true },
        deadlineMs: 2000,
      });
      expect(deleteOutcome).toMatchObject({ ok: true, result: { ok: true, name: "Pixel_8_API_35" } });
      expect(
        calls.some(
          (call) =>
            call.program === "avdmanager" &&
            call.args.join(" ") === "delete avd -n Pixel_8_API_35",
        ),
      ).toBe(true);
    } finally {
      try {
        localAdb?.dispose();
      } catch {
        // ignore
      }
      restoreTask();
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// Public repository privacy hygiene
// ---------------------------------------------------------------------------

describe("public repository privacy hygiene", () => {
  it("contains no personal home paths, Tailscale IPs or hardcoded secrets", async () => {
    const roots = [
      path.join(REPO_ROOT, "src"),
      path.join(REPO_ROOT, "gui"),
      path.join(REPO_ROOT, "skills"),
      path.join(REPO_ROOT, "test"),
    ];
    const files: string[] = [];
    const walk = async (dir: string) => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === ".git") continue;
          await walk(full);
        } else if (entry.isFile()) {
          files.push(full);
        }
      }
    };
    for (const root of roots) await walk(root);
    files.push(path.join(REPO_ROOT, "package.json"));

    const homePath = new RegExp("/" + "home/");
    const tailscale = new RegExp("\\b100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.\\d{1,3}\\.\\d{1,3}\\b");
    const secretPatterns: Array<{ name: string; regex: RegExp }> = [
      {
        name: "private key block",
        regex: new RegExp("-----BEGIN [A-Z ]*PRIVATE" + " KEY-----"),
      },
      { name: "GitHub token", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
      { name: "OpenAI-style key", regex: /\bsk-[A-Za-z0-9]{20,}\b/ },
      { name: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
      { name: "Slack token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
      { name: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
    ];

    const violations: string[] = [];
    for (const file of files) {
      const text = await fs.readFile(file, "utf8");
      const rel = path.relative(REPO_ROOT, file);
      if (homePath.test(text)) violations.push(`${rel}: personal home path`);
      if (tailscale.test(text)) violations.push(`${rel}: Tailscale IP`);
      for (const pattern of secretPatterns) {
        if (pattern.regex.test(text)) violations.push(`${rel}: ${pattern.name}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
