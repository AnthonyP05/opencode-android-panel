<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/banner-dark.svg">
    <img src="docs/banner-light.svg" width="720" alt="opencode-android-panel">
  </picture>
</p>

<h3 align="center">A live Android device in OpenCode, driven by you and your coding agent.</h3>

<p align="center">
  <a href="https://opencode.ai"><img src="https://img.shields.io/badge/OpenCode-v2.6.6%2B-0B7F45?style=flat-square&labelColor=30363D" alt="OpenCode v2.6.6+"></a>
  <a href="#how-it-works"><img src="https://img.shields.io/badge/GUI%20contract-1.22-0B7F45?style=flat-square&labelColor=30363D" alt="GUI contract 1.22"></a>
  <a href="#agent-tools"><img src="https://img.shields.io/badge/agent%20tools-15-0B7F45?style=flat-square&labelColor=30363D" alt="15 agent tools"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0B7F45?style=flat-square&labelColor=30363D" alt="MIT license"></a>
</p>

<p align="center">
  <strong>
  <a href="#quick-start">Quick start</a> &nbsp;·&nbsp;
  <a href="#features">Features</a> &nbsp;·&nbsp;
  <a href="#agent-tools">Agent tools</a> &nbsp;·&nbsp;
  <a href="#how-it-works">How it works</a> &nbsp;·&nbsp;
  <a href="#configuration">Configuration</a> &nbsp;·&nbsp;
  <a href="#reference">Reference</a>
  </strong>
</p>

<p align="center">
  <img src="docs/demo.gif" width="100%" alt="Live demo: asking OpenCode to open Firefox on a Galaxy Z Fold via the Android panel; the agent attaches wirelessly, launches Firefox, and the side panel mirrors the phone live.">
</p>
<p align="center"><sub>Live demo — the agent launches Firefox on a Galaxy Z Fold over wireless ADB while the panel mirrors it. <a href="docs/demo.mp4">Watch the 14 s MP4</a>.</sub></p>

<details>
<summary><b>High-resolution screenshot</b></summary>
<p align="center">
  <img src="docs/screenshot-fold.png" width="100%" alt="OpenCode Desktop with the Android panel mirroring a Galaxy Z Fold running Firefox over wireless ADB.">
</p>
</details>

**opencode-android-panel** mirrors an emulator or a physical phone in an OpenCode Desktop side panel and gives your agent 15 tools to drive the same screen: install the build, tap through the flow, read the UI tree, catch the crash. It works the same on a local or a remote OpenCode server. Remote frames travel over OpenCode's authenticated RPC, so there are no extra ports to open.

## Quick start

```sh
opencode plugin add github:AnthonyP05/opencode-android-panel#main
```

Open the panel with `mod+alt+a` or `/android`, pick a device, then ask your agent:

> *Install the debug APK, tap "Continue", and check how the dashboard looks on a foldable.*

**Needs** OpenCode v2.6.6+ and Android platform-tools (`adb`). `ffmpeg`, `emulator` + `avdmanager` and `aapt2` are optional; each one unlocks more (smooth streaming, AVD control, APK metadata).

<details>
<summary><b>More ways to install</b>: config file, local checkout, remote server, TUI</summary>

**Config file.** Add the plugin to `~/.config/opencode/opencode.jsonc` or a project's `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["github:AnthonyP05/opencode-android-panel#main"]
}
```

**Local checkout.** Clone, install, then list the folder in `plugins` as `"/path/to/opencode-android-panel"`:

```sh
git clone https://github.com/AnthonyP05/opencode-android-panel.git
cd opencode-android-panel && npm install
```

To try the Desktop panel for a single launch without editing config:

```sh
opencode-desktop --plugin-dir /path/to/opencode-android-panel/gui
```

**Remote server.** With OpenCode v2.6.6+, install the plugin on the server only. OpenCode Desktop fetches the `gui/` bundle from `GET /api/plugin/gui?include=files`, asks you to approve its capabilities (`process`, `network`, `server-write`), and turns on both the remote panel and the Desktop-local ADB bridge. Servers on 2.6.3–2.6.5 don't return `files`: upgrade them (`opencode upgrade && opencode service restart`) or install the plugin on the Desktop machine too.

**TUI against a remote server.** Local servers load `./tui` automatically. For a remote server, also add the plugin to `~/.config/opencode/cli.json`:

```json
{ "plugins": ["github:AnthonyP05/opencode-android-panel#main"] }
```

**Finding the SDK.** `adb` is found on `PATH`, through `ANDROID_HOME`, `ANDROID_SDK_ROOT` or `ADB_PATH`, in the standard SDK folders (`~/Android/Sdk`, `~/Library/Android/sdk`, `%LOCALAPPDATA%\Android\Sdk`, `~/.bubblewrap/android_sdk`), or from the [path options](#configuration).

</details>

## Features

<table>
  <tr>
    <td width="50%" valign="top">
      <b>Emulators and real phones</b><br>
      Boot, stop, snapshot and wipe AVDs headlessly, or mirror phones over USB and wireless ADB, with pairing and mDNS discovery.
    </td>
    <td width="50%" valign="top">
      <b>Local or remote, one panel</b><br>
      The same panel whether OpenCode runs on your laptop or on a server over SSH or VPN. The Desktop-local bridge even drives a phone plugged into your own machine.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <b>Build → install → crash → chat</b><br>
      Finds Gradle, Flutter and React Native/Expo APKs in the workspace and installs and launches them in one click. When the app crashes, one more click sends the stack trace and a screenshot to chat.
    </td>
    <td width="50%" valign="top">
      <b>Made for agents</b><br>
      15 tools and a bundled <code>android-panel</code> skill. Snapshots turn the screen into a compact, numbered tree the agent taps by label; screenshots come back as real images.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <b>Responsive presets</b><br>
      Compact, standard and large phones, foldable cover and unfolded, tablet, or a custom <code>W×H@DPI</code>, with one-click reset to native.
    </td>
    <td width="50%" valign="top">
      <b>Filmstrip and touch trails</b><br>
      Before/after frames for installs, taps, swipes and crashes, ready to scrub or attach to chat. Live ripples show where you or the agent touched.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <b>Guard rails</b><br>
      Per-session device leases, read-only protected phones, OpenCode permission checks on every mutating tool, and injection-safe process spawning.
    </td>
    <td width="50%" valign="top">
      <b>Terminal companion</b><br>
      <code>./tui</code> brings <code>/android</code> dialogs and a footer status to the OpenCode TUI: attach, screenshots, installs, form factors and crash reports.
    </td>
  </tr>
</table>

### Where to find it

| Surface | How |
|---|---|
| **Desktop panel** | `mod+alt+a` or `/android`. Tabs: **Screen**, **Apps**, **Logs**, **Devices** |
| **Command palette** | *Android: Send screenshot to chat* · *Android: Build & install latest APK* · *Android: Refresh devices* · *Android Panel Settings* |
| **Composer `+` menu** | *Android: Send screenshot to chat* |
| **TUI** (`./tui`) | `/android` menu, plus `/android-devices` · `/android-screenshot` · `/android-install` · `/android-form-factor` · `/android-crash` |

<details>
<summary><b>Panel tour</b></summary>

- **Header**: device picker (server devices, this computer, stopped AVDs), refresh, play/pause, form-factor switcher, filmstrip toggle, an **Agent access** toggle that respects protected and blocked devices, and an overflow menu.
- **Screen**: the mirrored display with exact tap and swipe mapping, live touch trails, screen-off and lock detection with **Wake screen**, the crash banner, the action filmstrip tray, and a nav dock (Back, Home, Recents, Rotate, Power, screenshot to chat) with a live FPS and codec readout.
- **Apps**: workspace APKs with variant badges and package/version metadata, **Install & launch**, a package launcher and a deep-link runner.
- **Logs**: the latest crash with **Send crash + screenshot to chat**, a severity filter, search, copy, clear and **Send logs to chat**.
- **Devices**: form-factor presets and a custom size dialog, AVD manager (start, stop, restart, snapshots, wipe with confirmation), wireless ADB pair/connect/discover, and a local/remote transport summary.
- **Pills**: the titlebar and composer pills, and the TUI's `home.footer.status` line, appear only while a device is attached.

</details>

## Agent tools

The plugin registers an `android` tool namespace and an `android-panel` skill that teaches the inspect → act → verify → logcat loop. In Code Mode the agent calls `android.<name>`; as direct tools they are `android_<name>`.

| Permission | Tools |
|---|---|
| *none (read-only)* | `devices` · `screenshot` · `snapshot` · `logcat` · `filmstrip` |
| `android_control` | `tap` · `swipe` · `type` · `key` · `form_factor` · `apk` launch/open URL · `logcat` and `filmstrip` clear |
| `android_install` | `apk` install/uninstall |
| `android_lifecycle` | `attach` (when booting an AVD) · `avd` (all but listing) · `wireless` pair/connect/disconnect |
| `android_shell` | `shell` (allowlisted, read-only commands) |

<details>
<summary><b>All 15 tools</b></summary>

| Tool | What it does |
|---|---|
| `android_devices` | Lists USB and wireless devices, running emulators, stopped AVDs and Desktop-local bridged devices |
| `android_attach` | Attaches the session to a device, boots and attaches a stopped AVD, or detaches |
| `android_screenshot` | Returns a PNG screenshot as image content the model can see |
| `android_snapshot` | Returns a numbered Set-of-Marks tree of interactive elements (passwords masked), optionally with a PNG |
| `android_tap` | Taps or long-presses by snapshot label, visible text, pixel `x`/`y` or normalized `nx`/`ny` |
| `android_swipe` | Swipes or scrolls by direction or explicit coordinates |
| `android_type` | Types into the focused field: fast ASCII path, Unicode through the ADBKeyboard IME (restored afterwards), optional `clear` and `commit` |
| `android_key` | Presses named keys (`back`, `home`, `recents`, `power`, `wakeup`, `enter`, …), rotates, or switches dark/light mode |
| `android_form_factor` | Applies a preset (`native`, `compact-phone`, `standard-phone`, `large-phone`, `foldable-cover`, `foldable-unfolded`, `tablet`) or a custom size and density |
| `android_apk` | Lists workspace APKs, installs (`latest: true` or a workspace path, optionally launching), uninstalls, launches a package or opens a deep link |
| `android_logcat` | Reads filtered, structured logcat, extracts the latest crash, or clears the buffer |
| `android_filmstrip` | Lists, inspects (as an image), captures or clears the session's before/after frames |
| `android_avd` | Lists, starts, stops, restarts, wipes or deletes AVDs and manages snapshots; destructive actions need `confirm: true` |
| `android_wireless` | Discovers (mDNS), lists, pairs, connects and disconnects wireless ADB devices |
| `android_shell` | Runs allowlisted, read-only diagnostics (`getprop`, `dumpsys`, `wm`, `pm`, `settings`, `logcat`, …) |

</details>

<details>
<summary><b>Require approval before the agent touches a device</b></summary>

OpenCode allows actions that no permission rule matches. To get a prompt before the agent taps, installs, boots an AVD or runs `android_shell`, add `ask` rules to `opencode.jsonc`:

```jsonc
{
  "permissions": [
    { "action": "android_control", "resource": "*", "effect": "ask" },
    { "action": "android_install", "resource": "*", "effect": "ask" },
    { "action": "android_lifecycle", "resource": "*", "effect": "ask" },
    { "action": "android_shell", "resource": "*", "effect": "ask" }
  ]
}
```

</details>

## How it works

<p align="center">
  <img src="docs/architecture.png" width="100%" alt="Architecture: OpenCode Desktop (side panel, stream controller, Desktop-local ADB bridge, TUI companion) exchanges RPC, events, loopback WebSocket frames and bridge polls with the OpenCode server plugin (session leases, frame hub and crash watchdog, 15 agent tools and skill, bridge registry), which drives emulators, physical phones and workspace builds over ADB.">
</p>

1. **The server plugin owns the devices.** It runs `adb` and the emulator, gives each session an exclusive device lease, captures frames, and registers the agent tools, the skill and the RPC endpoints.
2. **Desktop renders the panel and streams frames.** With a local server, frames arrive over a token-gated `127.0.0.1` WebSocket. With a remote server, they come through OpenCode's authenticated RPC long-poll.
3. **The bridge covers the third case.** Connected to a remote server with a phone plugged into your own machine? Desktop runs `adb` locally, and the server relays the agent's tool calls to it.

<details>
<summary><b>Frame pipeline and transports</b></summary>

| Tier | Pipeline | Used when |
|---|---|---|
| **1** | `adb exec-out screenrecord --output-format=h264` → `ffmpeg` → MJPEG | `ffmpeg` is available (the default path). Restarts cleanly at Android's `screenrecord` time limit |
| **2** | `adb exec-out screencap` (raw) → `ffmpeg` → MJPEG | `screenrecord` is blocked or unsupported on the device |
| **3** | `adb exec-out screencap -p` (PNG) | No `ffmpeg`, or `stream.mode: "screencap"` |

- **Local server**: a loopback WebSocket bound to `127.0.0.1`, gated by a 32-byte random token compared with `timingSafeEqual`, pushes binary frames straight into the panel's image surface. Any socket error falls back to RPC.
- **Remote server**: the `getFrame` RPC (via `Server.RpcAsync`) long-polls by frame sequence number (`cursor`, `waitMs`), and identical frames are dropped by SHA-256 etag before they are sent.
- **Desktop-local bridge**: Desktop runs the same tiered capture locally — live `screenrecord` → `ffmpeg` `mpjpeg` when local `ffmpeg` is available, raw `screencap` → `Images.UpdateRgba` (zero PNG overhead) when supported, and PNG fallback. It renders to its own surface and serves agent tool calls relayed through `bridgeCommandPoll` / `bridgeCommandResult`. Workspace APKs reach the bridge in chunks through `bridgeBlobGet`, up to 48 MiB.
- **Foldables & rotation**: a lightweight display watcher (`cmd display get-displays`, ~20 ms) follows fold/unfold, physical rotation, and active `displayId` changes live on both server and Desktop-local streams.
- **Idle**: capture stops when nobody is watching (tab hidden, panel closed) and resumes immediately when you return.

</details>

## Configuration

Everything works with no options. To set some, switch the plugin entry to its object form:

```jsonc
{
  "plugins": [
    {
      "package": "github:AnthonyP05/opencode-android-panel#main",
      "options": {
        "sdkPath": "~/Android/Sdk",
        "protectedModels": ["Pixel 8"],
        "stream": { "width": 540, "mode": "auto" },
        "emulator": { "headless": true }
      }
    }
  ]
}
```

<details>
<summary><b>All options</b></summary>

| Option | Default | Description |
|---|---|---|
| `adbPath`, `sdkPath`, `emulatorPath`, `ffmpegPath`, `avdmanagerPath`, `aaptPath`, `aapt2Path` | auto-discovered | Explicit tool or SDK root paths |
| `protectedSerials`, `protectedModels`, `protectedAvds` | `[]` | Case-insensitive globs (`*`, `?`) for devices the agent may view but not control |
| `allowedSerials` | `[]` | When non-empty, the agent can control only these devices |
| `allowProtectedAgent` | `false` | Lets the agent control protected devices. Agent arguments can't override it |
| `stream.width` | `540` | Mirror width in pixels (`240`–`1080`, made even) |
| `stream.jpegQuality` | `5` | `ffmpeg` MJPEG quality (`2` best … `20` smallest) |
| `stream.maxFrameBytes` | `262144` | Frame size budget. Larger frames make the encoder shrink |
| `stream.localMaxFps` / `remoteMaxFps` / `idleFps` | `20` / `20` / `1` | Frame-rate ceilings: local, remote, and idle polling |
| `stream.captureIdleStopMs` | `15000` | Stops capture this long after the last viewer leaves |
| `stream.localWs` | `true` | Use the loopback WebSocket when the server is local |
| `stream.mode` | `"auto"` | `"auto"`, `"mjpeg"` or `"screencap"` |
| `emulator.headless` | `true` | Boot AVDs with `-no-window`, so the panel is the emulator window |
| `emulator.gpu` | `["auto", "swiftshader_indirect", "host"]` | GPU modes to try in order (`angle_indirect` also accepted) |
| `emulator.audio` / `noBootAnim` / `coldBoot` | `false` / `true` / `false` | Emulator launch flags |
| `emulator.bootTimeoutMs` | `180000` | How long to wait for an AVD to boot |
| `filmstrip.enabled` / `maxEntries` | `true` / `12` | Per-session action filmstrip (`2`–`30` entries) |
| `idleDetachMs` | `600000` | Releases idle device leases after 10 minutes (`0` disables). Never powers a device off |

</details>

## Reference

<details>
<summary><b>Verification</b>: live server checks and the test suite</summary>

Checked against a live **OpenCode v2.6.6** server with the plugin installed:

| Request | Confirms |
|---|---|
| `GET /api/plugin` | The plugin is `active` with its `server`, `rpc`, `tui` and `gui` parts |
| `GET /api/plugin/gui?include=files` | The server ships the `gui/` bundle, so Desktop can load the panel remotely |
| `GET /api/skill` | The bundled `android-panel` skill is registered |
| `POST /api/rpc/android-panel/state` | The RPC router answers with session state and the detected host tools (`adb`, `emulator`, `ffmpeg`, `aapt2`) |

`npm run check` runs both typecheckers and the Vitest suite. CI runs the same steps on Ubuntu, macOS and Windows.

| Step | Covers |
|---|---|
| `typecheck:server` | Server, RPC, tools, TUI and tests |
| `typecheck:gui` | The GUI against the `@opencode/plugin` contract 1.22 types (`strict`, `checkJs`) |
| `test/core-discovery-metadata.test.ts` | Options, SDK and tool discovery, PNG/raw/JPEG framing, serial validation, device metadata |
| `test/core-safety-queue-filmstrip.test.ts` | Device policies and globs, the operation queue, filmstrip, touch trails, crash watchdog |
| `test/adb-actions.test.ts` | Input, form factors, UI dumps and snapshots, AVDs, wireless ADB, APKs, logcat |
| `test/stream-ws-bridge.test.ts` | `ffmpeg` arguments, MJPEG extraction, the frame hub, the loopback WebSocket, the bridge registry |
| `test/server-plugin-e2e.test.ts` | Plugin registration, the full agent tool loop, session isolation, tool guards, RPC contracts, the bridge end to end |
| `test/gui-tui-contract.test.ts` | Manifest schema and size limits, a static GUI contract audit, live GUI and TUI runs against the real server RPC, Desktop bridge commands, a repository privacy scan |

</details>

<details>
<summary><b>Known constraints</b></summary>

- **Experimental GUI API.** OpenCode Desktop's `./gui-experimental` contract (`1.22`) may change between OpenCode releases.
- **Remote GUI delivery needs a v2.6.6+ server.** Older 2.6.3–2.6.5 servers need the plugin installed on the Desktop machine as well.
- **Bridge APK limit.** APKs sent to a Desktop-local device are capped at 48 MiB (Desktop's plugin temp store has a 64 MiB quota). Install larger APKs from the machine the device is plugged into.
- **Secure screens.** Android blocks capture of `FLAG_SECURE` windows (banking, DRM, PIN prompts). The panel detects screen-off and lock states and offers **Wake screen** or unlock guidance; it never tries to bypass OS protections.
- **Sparse accessibility trees.** Some WebViews and games expose few nodes. Fall back to `android_screenshot` plus coordinate taps.

</details>

<details>
<summary><b>Security model</b></summary>

- **No shell injection.** Host tools (`adb`, `emulator`, `ffmpeg`, `aapt2`) run as argv arrays with `shell: false`. Windows `.bat` tools go through a wrapper that validates every argument against an allowlist. Arguments sent to `adb shell` are POSIX single-quoted.
- **Scoped permissions.** Mutating tools call `ctx.permission.assert` (`android_control`, `android_install`, `android_lifecycle`, `android_shell`) and never swallow a rejection.
- **Device protection.** `protectedSerials`, `protectedModels` and `protectedAvds` make devices read-only for the agent; `allowedSerials` limits it to an explicit list.
- **Workspace confinement.** APK installs resolve the `realpath` and refuse anything outside the workspace.
- **Secret handling.** Wireless pairing codes are redacted from logs and errors, password fields are masked as `••••` in snapshots, and the loopback and bridge tokens are 32 random bytes checked with `timingSafeEqual`.

</details>

## Development

```sh
npm install
npm run check   # typecheck:server + typecheck:gui + vitest
```

Node.js 22+ is needed for development and tests. The server is plain TypeScript and the GUI is a zero-build CommonJS folder (`gui/plugin.toml`, contract `1.22`), so there are no native builds.

## License

[MIT](LICENSE)
