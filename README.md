# opencode-android-panel

A native **Android emulator and physical device side panel** for **OpenCode Desktop (V2, GUI contract `1.22`)** and **OpenCode TUI** — shared seamlessly between you and your coding agent across **local and remote** OpenCode servers.

<p align="center">
  <img src="docs/panel-preview.png" alt="opencode-android-panel layout inside OpenCode Desktop" width="100%" />
</p>

> *Layout preview generated directly from the `gui/panel.js` component structure and OpenCode Desktop's semantic token system. To view live in OpenCode Desktop, launch with `opencode-desktop --plugin-dir ./gui` or add the plugin to `opencode.jsonc` (see [Installation](#installation)).*

---

## Why `opencode-android-panel`?

Most OpenCode Android plugins either target the deprecated Electron `.cjs` GUI format (ignored by OpenCode Desktop 2.6+), require macOS/iOS toolchains, or assume Desktop and server share `127.0.0.1` loopback. `opencode-android-panel` is built from the ground up for **OpenCode V2 (`@opencode/plugin` `2.6+` and GUI contract `1.22`)**:

- **Emulators + Physical Devices** — Boot, stop, restart, wipe, and snapshot Android Virtual Devices (AVDs) headlessly, *and* mirror/control physical Android phones over USB or Wireless ADB (`adb pair` / `adb connect` / mDNS discovery).
- **Local, Remote & Desktop-Local Topologies** — Works identically when Desktop and server are on the same machine, when Desktop connects to a remote Linux/SSH/VPN server (streaming frames over OpenCode's authenticated `Server.RpcAsync` channel with zero extra open ports), *and* in **Desktop-Local ADB Bridge** mode when your phone or emulator is plugged into your workstation while connected to a remote server.
- **Zero-Config Build-to-Device Loop + Crash-to-Chat** — Auto-discovers recently built Gradle, Flutter, and React Native/Expo APKs inside the workspace, reads package/version/launcher metadata via `aapt2`, installs & launches in one click, and runs a live `CrashWatchdog` (`logcat -b crash` / `FATAL EXCEPTION`) with one-click **"Send crash + screenshot to chat"**.
- **Form-Factor & Responsive Presets** — Switch any emulator or device between **Compact Phone**, **Standard Phone**, **Large Phone**, **Foldable Cover**, **Foldable Unfolded**, **Tablet**, or custom `W×H@DPI` (`wm size` + `wm density`) with instant **Reset to Native** — available in the sidebar, TUI, and `android_form_factor` agent tool.
- **Action Filmstrip & Live Touch Trails** — Keeps a per-session ring buffer of tagged before/after action frames (`Install APK`, `Tap`, `Swipe`, `Form Factor`, `Crash`) scrubbable in the sidebar and attachable to chat, plus a subtle `ui.canvas` vector overlay showing live tap ripples and swipe vectors as you or the agent interact with the device.
- **Compact Set-of-Marks Agent Toolkit + Bundled Skill** — Converts 30 KB raw `uiautomator` XML into a ~2 KB numbered interactive tree (`[4] Button "Continue" (180,1920)-(900,2040) id=btn_continue`) with password masking (`••••`), returns real PNG `FileContent` vision screenshots, enforces per-session device leases, protects personal phones via `protectedSerials`/`protectedModels`, and ships an auto-registered `android-panel` skill.
- **TUI Companion (`./tui`)** — Terminal users get `/android` interactive dialogs (device attach, screenshot, APK install, form-factor switch, crash report, logcat, AVD & wireless controls) plus a non-intrusive `home.footer.status` indicator when a device is attached.
- **Zero Mandatory Native Builds** — Pure TypeScript server + zero-build CommonJS ES2021 GUI folder (`plugin.toml`, contract `1.22`). Uses system `adb` (required) and upgrades smoothly when `ffmpeg`, `emulator`, `avdmanager`, or `aapt2` are present.

---

## Architecture

<p align="center">
  <img src="docs/architecture.png" alt="opencode-android-panel dual-topology architecture" width="100%" />
</p>

### Three-Tier Adaptive Frame Pipeline

| Tier | Pipeline | When used | Notes |
|---|---|---|---|
| **1 (Primary)** | `adb exec-out screenrecord --output-format=h264` → `ffmpeg` → MJPEG | `adb` + `ffmpeg` available (`stream.mode: "auto"` or `"mjpeg"`) | Smooth 15–20 fps, small ~20–60 KB frames, auto-recycles cleanly before Android's 180 s limit, retries once without `--size` if a device encoder rejects custom dimensions |
| **2 (Fallback)** | `adb exec-out screencap` (raw 12/16-byte RGBA) → `ffmpeg` → MJPEG | `screenrecord` blocked/unsupported while `ffmpeg` available | Adaptive active/idle polling, SHA-256 frame deduplication |
| **3 (Universal)** | `adb exec-out screencap -p` (PNG) | Zero extra dependencies (`ffmpeg` missing or `stream.mode: "screencap"`) | Strips prepended device warnings, locates PNG signature/IHDR, adaptive polling |

### Transport Selection

- **Local Desktop + Local Server (`Server.IsLocal() === true`)**: Upgrades to a token-gated `127.0.0.1` WebSocket (`timingSafeEqual` 32-byte hex token, 60 s ticket TTL) pushing binary JPEG/PNG frames directly into `Images.CreateSurface` + `Images.UpdateEncodedAsync`, automatically falling back to RPC long-poll on any socket error.
- **Remote Desktop → Remote Server (`Server.IsLocal() === false`)**: Uses OpenCode's authenticated `Server.RpcAsync("android-panel", "getFrame", { cursor, waitMs })` long-poll with `seq`/`etag` deduplication. No extra ports, reverse proxy rules, or loopback assumptions required.
- **Desktop-Local ADB Bridge**: When connected to a remote server, OpenCode Desktop can simultaneously drive a phone or emulator plugged into your workstation via `Process.Spawn`/`RunAsync`, render directly to your local GPU surface, and relay agent tool calls (including chunked workspace APK transfers up to 48 MiB) over `bridgeCommandPoll` / `bridgeCommandResult` / `bridgeBlobGet`.

---

## Requirements

- **OpenCode V2** (`2.6.3+`) with **OpenCode Desktop** supporting GUI plugin contract **`1.22`** (or OpenCode CLI/TUI for server + `./tui`).
- **Node.js `22+`** (for development/tests).
- **Android SDK Platform-Tools (`adb`)** on `PATH`, via `ANDROID_HOME` / `ANDROID_SDK_ROOT` / `ADB_PATH`, in standard SDK locations (`~/Android/Sdk`, `~/Library/Android/sdk`, `%LOCALAPPDATA%\Android\Sdk`, `~/.bubblewrap/android_sdk`), or set via plugin options.
- **Optional (gracefully degraded if absent):**
  - `ffmpeg` (for continuous H.264→MJPEG streaming; falls back to PNG `screencap -p` if missing)
  - Android `emulator` + `avdmanager` (for AVD boot/stop/wipe/snapshots; physical USB & wireless devices still work without them)
  - `aapt2` / `aapt` (for rich workspace APK package/version/activity badging; install still works without them)

---

## Installation

### 1. From GitHub (recommended)

```sh
opencode plugin add github:AnthonyP05/opencode-android-panel
```

Or add directly to `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "github:AnthonyP05/opencode-android-panel"
  ]
}
```

### 2. From a local checkout

```sh
git clone https://github.com/AnthonyP05/opencode-android-panel.git
cd opencode-android-panel
npm install
```

Add the checkout directory to `~/.config/opencode/opencode.jsonc` (or a project's `opencode.jsonc`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "/path/to/opencode-android-panel"
  ]
}
```

To preview the Desktop GUI plugin for a single launch without editing config:

```sh
opencode-desktop --plugin-dir /path/to/opencode-android-panel/gui
```

### 3. Remote Server + Desktop Setup

OpenCode Desktop loads GUI plugins (`./gui-experimental`) from the **Desktop machine's** local configuration, while agent tools and RPC run on the **server**. For a remote server setup:

1. Add `opencode-android-panel` to `~/.config/opencode/opencode.jsonc` on your **remote server** (enables agent tools, RPC, streaming, and bridge endpoint).
2. Add `opencode-android-panel` to `~/.config/opencode/opencode.jsonc` on your **Desktop machine** (loads the contract `1.22` side panel and optional Desktop-local ADB bridge).
3. Approve the plugin's declared capabilities (`process`, `network`, `server-write`) when Desktop prompts on first load.

### 4. TUI-only against a remote server

OpenCode automatically loads `./tui` alongside the server plugin for local servers. When connecting the CLI/TUI to a remote server, also add it to `~/.config/opencode/cli.json`:

```json
{
  "plugins": ["github:AnthonyP05/opencode-android-panel"]
}
```

---

## Configuration

Pass options using the object plugin form in `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:AnthonyP05/opencode-android-panel",
      "options": {
        "sdkPath": "~/Android/Sdk",
        "protectedModels": ["Pixel 9 Pro"],
        "protectedSerials": [],
        "allowedSerials": [],
        "allowProtectedAgent": false,
        "stream": {
          "width": 540,
          "jpegQuality": 5,
          "localMaxFps": 20,
          "remoteMaxFps": 12,
          "idleFps": 1,
          "localWs": true,
          "mode": "auto"
        },
        "emulator": {
          "headless": true,
          "gpu": ["auto", "swiftshader_indirect", "host"],
          "audio": false,
          "noBootAnim": true,
          "bootTimeoutMs": 180000
        },
        "filmstrip": {
          "enabled": true,
          "maxEntries": 12
        },
        "idleDetachMs": 600000
      }
    }
  ]
}
```

| Option | Default | Description |
|---|---|---|
| `adbPath`, `sdkPath`, `emulatorPath`, `ffmpegPath`, `avdmanagerPath`, `aaptPath`, `aapt2Path` | auto-discovered | Explicit executable or SDK root overrides |
| `protectedSerials`, `protectedModels`, `protectedAvds` | `[]` | Glob patterns (`*`, `?`, case-insensitive) marking personal devices read-only for agents |
| `allowedSerials` | `[]` | Optional strict allowlist; when non-empty, unlisted devices are blocked from agent control |
| `allowProtectedAgent` | `false` | Explicitly allow agent mutations on protected devices (cannot be overridden by agent arguments) |
| `stream.width` | `540` | Mirror output width in pixels (`240..1080`, forced even) |
| `stream.jpegQuality` | `5` | `ffmpeg` MJPEG quality (`2` best .. `20` smallest) |
| `stream.maxFrameBytes` | `262144` | Encoded frame budget; auto-shrinks quality/width when exceeded |
| `stream.localMaxFps` / `remoteMaxFps` / `idleFps` | `20` / `12` / `1` | Adaptive publish frame rates (ramps up on input, throttles when static) |
| `stream.localWs` | `true` | Enable loopback `127.0.0.1` WebSocket fast path when `Server.IsLocal()` is true |
| `stream.mode` | `"auto"` | `"auto"`, `"mjpeg"`, or `"screencap"` |
| `emulator.headless` | `true` | Launch AVDs with `-no-window` so the sidebar *is* the emulator window |
| `emulator.gpu` | `["auto", "swiftshader_indirect", "host"]` | Ordered GPU fallback chain when booting AVDs |
| `filmstrip.enabled` / `maxEntries` | `true` / `12` | Per-session action filmstrip ring buffer (`2..30`) |
| `idleDetachMs` | `600000` | Auto-release idle device leases after 10 minutes (`0` disables; never powers off devices) |

---

## Agent Tools & Bundled Skill

The plugin registers the **`android`** tool namespace (`codemode: true`) plus the **`android-panel`** skill (`skills/android-panel/SKILL.md`), teaching agents the inspect → act → verify → logcat loop automatically.

| Tool | Purpose | Permission Action |
|---|---|---|
| `android_devices` | List USB/wireless devices, running emulators, stopped AVDs, and Desktop-local bridged devices | *(read-only)* |
| `android_attach` | Attach session to a device, boot & attach a stopped AVD, or detach (`detach: true`) | `android_lifecycle` (only when booting an AVD) |
| `android_screenshot` | Capture PNG screenshot returned as real vision `FileContent` (`data:image/png;base64,...`) | *(read-only)* |
| `android_snapshot` | Bounded `uiautomator` Set-of-Marks accessibility tree (~2 KB, password masked) + optional PNG | *(read-only)* |
| `android_tap` | Tap or long-press by Set-of-Marks `label`, visible `text`, pixel `x`/`y`, or normalized `nx`/`ny` | `android_control` |
| `android_swipe` | Swipe or multi-step scroll by direction (`up`/`down`/`left`/`right`) or explicit coordinates | `android_control` |
| `android_type` | Type text (chunked ASCII fast-path + Unicode clipboard / ADB IME fallback, `clear`, `commit`) | `android_control` |
| `android_key` | Press named hardware/nav keys (`back`, `home`, `recents`, `power`, `enter`, etc.), rotate, or toggle dark/light mode | `android_control` |
| `android_form_factor` | Switch responsive presets (`native`, `compact-phone`, `standard-phone`, `large-phone`, `foldable-cover`, `foldable-unfolded`, `tablet`) or custom `W×H@DPI` | `android_control` |
| `android_apk` | Auto-detect workspace APKs (`list`), install (`latest: true` or workspace-relative `path`, with `launch: true`), `uninstall`, `launch` package, or `open_url` deep link | `android_install` / `android_control` |
| `android_logcat` | Read filtered structured logcat, extract latest `crash` (`FATAL EXCEPTION` stack trace), or `clear` | *(read-only)*; `android_control` on `clear` |
| `android_filmstrip` | List, inspect (returns `FileContent` image), capture, or clear session action filmstrip | *(read-only)*; `android_control` on `clear` |
| `android_avd` | Manage AVDs (`list`, `start`, `stop`, `restart`, `wipe`, `delete`, `snapshot_list`/`save`/`load`/`delete`) | `android_lifecycle` |
| `android_wireless` | Manage Wireless ADB (`discover` mDNS, `pair`, `connect`, `disconnect`) | `android_lifecycle` |
| `android_shell` | Run strict argv-only allowlisted read-only diagnostic commands (`getprop`, `dumpsys`, `wm`, `pm list`, etc.) | `android_shell` |

---

## Desktop Shortcuts, Panel Tabs & TUI Commands

### OpenCode Desktop Panel (`AddPanel`, width `390pt`, narrow/mobile drawer supported)

- **Header Bar:** Grouped Device Picker popover (Server Devices / This Computer / Stopped AVDs), Refresh, Play/Pause Stream, Form-Factor quick switcher, Filmstrip toggle, **Agent On/Off** pill, Overflow menu (Rotate, Dark Mode, Snapshots, Wireless ADB, Compact view, Settings).
- **Screen Tab:** Centered phone bezel + `ui.surface` (`fit: "contain"`, exact `nx`/`ny` coordinate mapping, `captureKeys: true`), live `ui.canvas` Touch Trails overlay, Crash-to-Chat alert banner, collapsible Action Filmstrip tray (click any card to preview Before/After or attach to chat), and Hardware Nav Dock (Back, Home, Recents, Rotate, Power, Screenshot to Chat, live FPS/codec/mode readout).
- **Apps Tab:** Auto-detected workspace APKs with variant badge, package/version metadata, one-click **Install & Launch**, manual package launcher, and deep-link runner.
- **Logs Tab:** Latest crash card with **"Send crash + screenshot to chat"**, severity segmented filter (`All / Error / Warn / Info`), `Crashes` pill, search filter, Copy, Clear, and **"Send logs to chat"**.
- **Devices Tab:** Form-Factor presets + Custom dialog, AVD manager (Start/Stop/Restart/Snapshots/Wipe with destructive confirmation), Wireless ADB Pair/Connect/Discover, and Local/Remote transport summary.
- **Commands & Menus:**
  - `mod+alt+a` / `/android` — Toggle Android Panel
  - `mod+alt+shift+s` / `/android-screenshot` — Capture Android Screenshot to Chat
  - `/android-install` — Install Latest Workspace APK
  - `/android-refresh` — Refresh Android Devices
  - `/android-settings` — Open Android Panel Settings (`Settings › Android Panel`)
  - Composer `+` menu (`composer.add`) — **Attach Android screenshot**
  - Titlebar pill & Composer pill — Shown only while a device is attached (zero idle clutter)

### OpenCode TUI (`./tui`)

- `/android` — Interactive menu dialog (attach/boot, detach, screenshot, install APK, form factors, crash report, logcat, AVD & wireless controls)
- `/android-devices`, `/android-screenshot`, `/android-install`, `/android-form-factor`, `/android-crash`
- `home.footer.status` — Shows `Android: <device>` (and `[CRASH]` alert if a crash is detected) only when attached

---

## Verified Proof & Test Evidence

Every layer of `opencode-android-panel` has been verified against both the real installed **`@opencode/plugin` (`2.6.6`, GUI contract `1.22`)** type definitions and a live **`opencode v2.6.3`** server.

### 1. Live `opencode v2.6.3` Server Verification

Loading the plugin in an isolated workspace against `opencode v2.6.3` (output paths sanitized):

```json
// GET /api/plugin
{
  "id": "opencode-android-panel",
  "source": { "type": "local", "path": "/path/to/opencode-android-panel" },
  "features": {
    "server": true,
    "tui": true,
    "rpc": true,
    "gui": true
  },
  "state": { "status": "active" }
}
```

```json
// GET /api/plugin/gui?id=opencode-android-panel
{
  "data": {
    "directory": "/path/to/opencode-android-panel/gui",
    "manifest": "/path/to/opencode-android-panel/gui/plugin.toml",
    "revision": "d4efd7090aa0da5a5f01e75415278762c52710c81096ca04075e71efcb70e620",
    "options": {}
  }
}
```

```json
// GET /api/skill (filtered)
[{ "id": "android-panel", "name": "android-panel" }]

// POST /api/rpc/android-panel/state
{
  "output": {
    "sessionID": "ses_final_verify",
    "attached": false,
    "device": null,
    "activeFormFactor": "native",
    "agentAccess": false,
    "busy": null,
    "stream": { "active": false, "starting": false, "targetFps": 20, "fps": 0, "consecutiveFailures": 0 },
    "latestCrash": null,
    "filmstripCount": 0,
    "tools": { "adb": true, "emulator": false, "ffmpeg": true, "aapt2": true },
    "streamSettings": { "width": 540, "jpegQuality": 5, "maxFps": 20, "mode": "auto" }
  }
}
```

### 2. Automated Typecheck, Contract & Integration Test Suite (`npm run check`)

```text
> npm run typecheck:server   → tsc --noEmit -p tsconfig.json        (0 errors)
> npm run typecheck:gui      → tsc --noEmit -p gui/tsconfig.json    (0 errors, strict + checkJs)
> npm test                   → vitest run

 ✓ test/core-safety-queue-filmstrip.test.ts (38 tests)
 ✓ test/core-discovery-metadata.test.ts     (39 tests)
 ✓ test/stream-ws-bridge.test.ts            (27 tests)
 ✓ test/adb-actions.test.ts                 (31 tests)
 ✓ test/server-plugin-e2e.test.ts           ( 7 tests)
 ✓ test/gui-tui-contract.test.ts            (11 tests)

 Test Files  6 passed (6)
      Tests  153 passed (153)
```

What the 153 tests verify:
- **GUI Contract `1.22` & UI Compliance (`test/gui-tui-contract.test.ts`)**: Strict `plugin.toml` JSON Schema validation, file/size caps (< 2 MiB/file, < 16 MiB total), 0 missing `I18n.T` keys across all 416 strings, 100% verified `BuiltinIconName` + custom `gui/icons/*.svg`, zero hardcoded hex colors, zero forbidden ES2022+/DOM/Node globals, and **in-process live `gui/init.js` ↔ real `src/index.ts` RPC integration** exercising all 4 tabs, `Images.UpdateEncodedAsync(surface, Uint8Array)` frame delivery, human tap/swipe/key input, form-factor preset & custom dialog, filmstrip, touch trails, crash banner, settings search row IDs, and leak-free `Disposing` cleanup.
- **TUI Companion (`test/gui-tui-contract.test.ts`)**: Live `src/tui.tsx` wired to real server RPC handlers verifying `/android` commands, dialogs, RPC events, and `home.footer.status`.
- **Full Server Plugin & Agent Tool Loop (`test/server-plugin-e2e.test.ts`)**: Full `devices → attach → apk install/launch → snapshot → tap(label) → screenshot (PNG FileContent) → form_factor → filmstrip → logcat crash` loop, `protectedModels` / `AGENT_ACCESS_REVOKED` / permission propagation / `DEVICE_IN_USE` / `session.deleted` cleanup, and Desktop-local bridge E2E including chunked `bridgeBlobGet` APK installation.
- **Core, Streaming, WS, Bridge & ADB Actions (`test/core-*.test.ts`, `test/stream-ws-bridge.test.ts`, `test/adb-actions.test.ts`)**: Cross-platform SDK discovery, binary PNG/raw/MJPEG framing, `FrameHub` dedupe/long-poll/abort, token-gated `127.0.0.1` WebSocket, `BridgeRegistry` auth/TTL/48 MiB cap, all 7 form-factor presets, bounded `uiautomator` Set-of-Marks parser & password masking, AVD port allocation/boot/snapshots, wireless ADB pairing secret redaction, workspace-confined APK resolution, and structured logcat/crash extraction.
- **Public Privacy Guard**: Automated scan confirming zero personal home paths, private IPs, or hardcoded credentials anywhere in the repository.

---

## Known Constraints & Trade-offs

- **Experimental GUI API (`1.22`)**: OpenCode Desktop's `./gui-experimental` API is marked experimental and may evolve across OpenCode releases.
- **Desktop GUI discovery on remote servers**: OpenCode Desktop loads GUI plugins from the Desktop machine's local config rather than fetching GUI folders from a remote server, so remote setups install the plugin on both machines.
- **Bridge APK size cap**: Desktop-local bridge transfers workspace APKs via chunked RPC into Desktop's confined plugin temp store (64 MiB shared quota), capped at **48 MiB**. Larger APKs should be installed via a server-attached device or directly from the Desktop machine.
- **Secure windows (`FLAG_SECURE`)**: Android blocks `screenrecord` and `screencap` on protected screens (banking/DRM/password prompts). The plugin surfaces a clear status message rather than attempting to bypass OS protections.
- **WebViews & games**: Some WebViews and canvas-rendered games expose sparse accessibility trees; use `android_screenshot` + coordinate `android_tap` as fallback.
- **Zero-CPU idle policy**: Frame capture automatically stops when the panel tab is inactive, closed, or the Desktop window loses focus/visibility, and resumes seamlessly on focus.

---

## Security Model

- **No shell injection**: Every host tool (`adb`, `emulator`, `ffmpeg`, `aapt2`) runs via `spawn`/`execFile` with argv arrays and `shell: false` (Windows `.bat` tools run through an allowlist-validated wrapper). Dynamic arguments sent to `adb shell` are strictly POSIX single-quoted.
- **Scoped OpenCode permissions**: Mutating agent tools enforce `ctx.permission.assert` (`android_control`, `android_install`, `android_lifecycle`, `android_shell`) and never swallow rejection errors.
- **Device protection**: `protectedSerials` / `protectedModels` / `protectedAvds` make personal devices read-only for agents; `allowedSerials` restricts agent control to an explicit allowlist.
- **Workspace confinement**: APK installation verifies `realpath` remains strictly inside the workspace directory.
- **Secret redaction**: Wireless ADB pairing codes are never logged or returned in errors; `password="true"` fields in UI trees are masked as `••••`; loopback WS and bridge tokens use 32-byte random hex validated with `crypto.timingSafeEqual`.

---

## Development

```sh
npm install
npm run typecheck:server   # Type-check server, RPC, tools, TUI, and tests
npm run typecheck:gui      # Type-check GUI against @opencode/plugin contract 1.22 (strict + checkJs)
npm test                   # Run full Vitest suite (153 tests)
npm run check              # Run all typechecks + tests
```

## License

[MIT](./LICENSE)
