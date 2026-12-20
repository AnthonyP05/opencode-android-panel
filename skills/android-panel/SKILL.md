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

1. **Find a target** — `android_devices` lists connected devices and stopped AVDs, including their state (`device`, `unauthorized`, `offline`, `no-permissions`) and protection status.
2. **Attach** — `android_attach` with the chosen `deviceId`/`serial`, or an `avdName` with `boot: true` to boot a stopped AVD. Only one device is attached to a session at a time; attaching another switches to it.
3. **Build and install** — `android_apk` with `action: "list"` finds workspace APKs. Install with `action: "install"`, `latest: true`, `launch: true` (or pass a specific `path` and `launch: true`).
4. **Inspect** — `android_snapshot` returns a compact, labelled UI tree with text, content descriptions, roles, state, and bounds. Use it as the primary source of truth for what is on screen.
5. **Interact**
   - `android_tap` with `label` (the numbered mark from the latest snapshot) or `text` (visible text / content-desc) to click or press.
   - `android_type` after focusing a text field to enter text.
   - `android_swipe` to scroll or drag.
   - `android_key` for system keys (Back, Home, Enter, etc.).
6. **Verify** — take a fresh `android_snapshot` (fast, text-based) or `android_screenshot` (pixels/vision) and confirm the expected UI state.
7. **Check for errors** — after a crash, ANR, or unexpected screen, call `android_logcat` with `action: "crash"` for the latest crash stack trace, or filter for `level: "E"` / the app's `packageName` to inspect recent errors.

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

- Use `android_screenshot` when layout, spacing, colors, images, custom drawing, or visual regressions matter. Screenshots are also recorded in the session filmstrip.
- Use `android_filmstrip` to review the before/after sequence of actions and captures. List the filmstrip to see recent entries, then inspect a specific entry by `entryId` when you need the image. This is ideal for confirming a tap or form-factor change visually.

## Debugging

- `android_logcat` with `action: "crash"` returns the latest crash report with the full stack trace. Read the top exception and the first app frame before changing code.
- For non-fatal issues, call `android_logcat` with a `packageName` filter or error level to surface warnings/errors around the failing screen.
- If a snapshot is empty or missing expected nodes, check whether the app is showing a dialog, still loading, on a different screen, or rendering inside a WebView/SurfaceView. Take a screenshot to see what is actually visible.
- `unauthorized` devices need the human to accept the USB debugging prompt on the phone; `offline` devices usually need a reconnect. Ask the human rather than trying to force it.

## Safety notes

- **Protected devices are read-only for agents.** A protected device or AVD may be attached for viewing, but mutating tools are blocked. Do not attempt to bypass protection by switching devices, clearing state, or shelling out to `adb`; ask the human to use the panel controls or choose an unprotected emulator.
- **Never retry an interrupted mutation without inspecting state first.** Installs, taps, typing, swipes, form-factor changes, and AVD start/stop/snapshot can time out or lose their connection after the command may already have executed. When an error says `mayHaveExecuted` (or is a timeout/cancellation), first inspect with `android_state`, `android_devices`, `android_snapshot`, or `android_logcat` to determine whether the change took effect. Only retry once you know it did not.
- **WebViews, games, and custom-drawn surfaces fall back to screenshots.** Their internal elements often do not appear in the UI hierarchy; take a fresh `android_screenshot`, derive coordinates from what is visible, and tap the coordinates. Re-verify visually after each interaction.
- **Password fields are masked.** Snapshot nodes with `password="true"` do not expose their contents; confirm focus and state instead of expecting the typed value in the tree.
- **Leave the device usable.** Reset the form factor to `native` after responsive testing and avoid leaving long-running installs, dialogs, or disabled radios behind.
