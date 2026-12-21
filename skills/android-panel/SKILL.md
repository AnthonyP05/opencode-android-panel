---
name: android-panel
description: Develop, run, verify, and debug Android apps with the opencode-android-panel live device and emulator tools. Use when building or testing an Android app, inspecting the UI hierarchy, tapping or typing, capturing screenshots or filmstrips, testing responsive form factors, or diagnosing crashes and logcat on a connected emulator or physical device.
---

# Android Panel

Use the `android_*` tools to drive an emulator or physical Android device through the shared panel. The panel keeps the device state, UI tree, screenshots, filmstrip, and logs in sync for you and the human watching the panel.

## Golden rules

- **Prefer `android_*` tools over raw `adb` shell commands.** The tools handle device leases, protected-device policies, UI-tree parsing, coordinate mapping, filmstrip capture, and structured errors. Raw `adb` bypasses all of that and can fight with the panel.
- **Tap by `label` or `text`, not guessed coordinates.** Read a fresh `android_snapshot` first and use the labelled node or visible text.
- **Verify every action.** After tapping, typing, swiping, installing, or changing form factor, take a fresh `android_snapshot` or `android_screenshot` before claiming it worked.
- **Never blindly retry an interrupted mutation.** See Safety below.

## Recommended loop

1. **Find a target** — `android_devices` lists connected devices and stopped AVDs, including their state (`device`, `unauthorized`, `offline`, `no-permissions`), display size and orientation, Android version and API level, and agent policy (`allowed`, `protected` = read-only, `blocked`).
2. **Attach** — `android_attach` with the chosen `deviceId`/`serial`, or a stopped AVD by its AVD id (as `deviceId`) or `avdName` to boot it (booting asks for permission). Only one device is attached to a session at a time; attaching another switches to it. If the human has turned agent access off, attach and detach fail with `AGENT_ACCESS_REVOKED`: ask them instead.
3. **Build and install** — `android_apk` with `action: "list"` finds workspace APKs. Install with `action: "install"`, `latest: true`, `launch: true` (or pass a specific `path` and `launch: true`).
4. **Inspect** — `android_snapshot` returns a compact, labelled UI tree with text, content descriptions, roles, state, and bounds. Use it as the primary source of truth for what is on screen.
5. **Interact**
   - `android_tap` with `label` (the numbered mark from the latest snapshot) or `text` (visible text / content-desc) to click or press.
   - `android_type` after focusing a text field to enter text. Plain ASCII always works. Other Unicode (accents, emoji, CJK) needs the ADBKeyboard IME (`com.android.adbkeyboard`) on the device; without it the call fails with `TEXT_INPUT_UNSUPPORTED`, so ask the human to install it or stick to ASCII. The clipboard is never used. `commit: true` presses Enter afterwards.
   - `android_swipe` to scroll or drag (see the direction convention below).
   - `android_key` for system keys (Back, Home, Enter, etc.), and to rotate (`rotate: "landscape"`) or switch `appearance` (dark/light).
6. **Verify** — take a fresh `android_snapshot` (fast, text-based) or `android_screenshot` (pixels/vision) and confirm the expected UI state.
7. **Check for errors** — after a crash, ANR, or unexpected screen, call `android_logcat` with `action: "crash"` for the latest crash stack trace, or filter for `level: "E"` / the app's `packageName` to inspect recent errors.

## Swipe direction

`android_swipe` `direction` is always the way the **finger** moves, whether or not `steps` is given:

| direction | finger | effect in a list or pager |
| --- | --- | --- |
| `up` | lower middle → upper middle | scrolls towards the end of the list (content moves up, revealing what is below) |
| `down` | upper middle → lower middle | scrolls back towards the top |
| `left` | right → left | next page / tab |
| `right` | left → right | previous page / tab |

`steps: 5` repeats the same swipe five times and does not change what the direction means. Direction swipes run through the middle of the screen; for edge gestures (pulling down the notification shade, back gestures) pass explicit `x1/y1/x2/y2` or normalized `nx1/ny1/nx2/ny2` coordinates instead.

## Responsive testing

Use `android_form_factor` to switch the attached device to a preset layout without editing emulator config:

- `compact-phone` — small single-handed phone (~360 dp wide)
- `standard-phone` — modern flagship phone
- `large-phone` — large high-DPI phone
- `foldable-cover` — narrow outer foldable display
- `foldable-unfolded` — wide inner foldable display
- `tablet` — medium/expanded tablet layout
- `native` — restore the device's physical resolution and density

Recommended sweep: check `compact-phone`, `foldable-unfolded`, and `tablet`, verifying with a fresh snapshot/screenshot at each size, then always call `android_form_factor` with `preset: "native"` when finished so you do not leave the device in an override resolution.

## Visual verification and filmstrip

- Use `android_screenshot` when layout, spacing, colors, images, custom drawing, or visual regressions matter. Screenshots are also recorded in the session filmstrip (`recordFilmstrip: false` skips that).
  - By default it returns the full-size PNG. `format: "jpeg"` and/or `maxWidth: <pixels>` (minimum 64, never scaled up) return a much smaller image, which saves context when you take many. Both need ffmpeg on the server; without it you get the full-size PNG and a note saying so.
  - A scaled image is smaller than the device. Its result reports `width`/`height` (the image) and `sourceWidth`/`sourceHeight` (the device). Tap with normalized `nx`/`ny`, or multiply pixel positions read off the image by `sourceWidth / width` before passing them as `x`/`y`.
- Use `android_filmstrip` to review the before/after sequence of actions and captures:
  - `action: "list"` (the default) lists recent entries; `includeData: true` also attaches the latest images (up to 6).
  - `action: "get"` with `entryId` returns that entry's image. Passing only `entryId` does the same, because `get` is the default when an `entryId` is given.
  - `action: "capture"` (optional `label`) captures the current screen as a new filmstrip entry and returns it: a screenshot that stays in the sequence, useful as a "before" frame.
  - `action: "clear"` empties the filmstrip (asks for permission).

  This is ideal for confirming a tap or form-factor change visually.

## Emulators, wireless and shell

- `android_avd` manages emulators: `list`, `start`, `stop`, `restart`, snapshots (`snapshot_list`, `snapshot_save`, `snapshot_load`), and `wipe`, `delete` and `snapshot_delete`, which need `confirm: true`. Only confirm a destructive action the human asked for. Permission is asked per action and AVD, so approving `start` never approves `wipe` or `delete`. If the server and a Desktop both have an AVD with the same name, pass its `avdId` from `android_devices` (with `name` too, the two must name the same AVD). Stopping an emulator another session is attached to fails with `DEVICE_IN_USE`. Leave it alone.
- `android_wireless` covers Wi-Fi debugging: `discover`, `pair` (the address and 6-digit code shown on the phone), `connect`, `disconnect`, `list`. Pairing codes come from the human; never guess them. `disconnect` always needs the device's `address`, because there is no disconnect-all for agents. It fails with `DEVICE_IN_USE` while another session uses that device.
- `android_shell` runs one allowlisted, read-only diagnostic command (`getprop`, `dumpsys`, `pm list`, `settings get`, `logcat -d`, ...) and each exact command line is approved separately. Prefer the dedicated tools; use the shell only for facts they don't expose.

## Code Mode

In Code Mode the same tools are under `tools.android.*` inside `execute`, for example `await tools.android.snapshot({})` or `await tools.android.tap({ label: 3 })`. A script can chain an action and its check, but read each result before the next mutation, and never loop retries of a mutation inside a script.

## Debugging

- `android_logcat` with `action: "crash"` returns the latest crash report with the full stack trace. Read the top exception and the first app frame before changing code.
- For non-fatal issues, call `android_logcat` with a `packageName` filter or error level to surface warnings/errors around the failing screen.
- If a snapshot is empty or missing expected nodes, check whether the app is showing a dialog, still loading, on a different screen, or rendering inside a WebView/SurfaceView. Take a screenshot to see what is actually visible.
- `unauthorized` devices need the human to accept the USB debugging prompt on the phone; `offline` devices usually need a reconnect. Ask the human rather than trying to force it.

## Safety notes

- **Protected devices are read-only for agents.** A protected device or AVD may be attached for viewing, but mutating tools are blocked. Do not attempt to bypass protection by switching devices, clearing state, or shelling out to `adb`; ask the human to use the panel controls or choose an unprotected emulator.
- **Never retry an interrupted mutation without inspecting state first.** Installs, taps, typing, swipes, form-factor changes, and AVD start/stop/snapshot can time out or lose their connection after the command may already have executed. When an error says `mayHaveExecuted` (or is a timeout/cancellation), first inspect with `android_devices`, `android_snapshot`, `android_filmstrip`, or `android_logcat` to determine whether the change took effect. Only retry once you know it did not.
- **WebViews, games, and custom-drawn surfaces fall back to screenshots.** Their internal elements often do not appear in the UI hierarchy; take a fresh `android_screenshot`, derive coordinates from what is visible (scaled by `sourceWidth / width` if you asked for `maxWidth`), and tap the coordinates. Re-verify visually after each interaction.
- **Rotation is handed back.** If you lock the rotation with `android_key` `rotate`, the device's own rotation setting is restored when the session detaches. You do not need to reset it, but rotate back if the human expects a particular orientation while still attached.
- **Password fields are masked.** Snapshot nodes with `password="true"` do not expose their contents; confirm focus and state instead of expecting the typed value in the tree.
- **Leave the device usable.** Reset the form factor to `native` after responsive testing and avoid leaving long-running installs, dialogs, or disabled radios behind.
