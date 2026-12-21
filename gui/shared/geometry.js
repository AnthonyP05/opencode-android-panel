// Pure coordinate, gesture and touch-trail geometry helpers for the Android Panel GUI.

"use strict";

/** @typedef {import("./types.js").TouchTrailEvent} TouchTrailEvent */

const TRAIL_LIFETIME_MS = 1100;
const SWIPE_THRESHOLD_NORMALIZED = 0.02;
const LONG_PRESS_MS = 500;

/**
 * @typedef {{ x: number, y: number, nx: number, ny: number }} PointerPoint
 * @typedef {{ x: number, y: number, nx: number, ny: number, inside: boolean }} DevicePoint
 * @typedef {{
 *   kind: "tap" | "long-press" | "swipe",
 *   x1: number, y1: number, x2: number, y2: number,
 *   nx1: number, ny1: number, nx2: number, ny2: number,
 *   durationMs: number,
 * }} Gesture
 * @typedef {{ x1: number, y1: number, x2: number, y2: number, durationMs: number }} SwipeParams
 * @typedef {{ kind: "type", text: string } | { kind: "key", key: string }} MappedKey
 * @typedef {{
 *   width: number, height: number,
 *   screenW: number, screenH: number,
 *   bezelW: number, bezelH: number,
 *   bezelPad: number, bezelRadius: number, screenRadius: number,
 *   frameRatio: number,
 * }} BezelLayout
 */

/**
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clamp(value, min, max) {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

/**
 * Largest valid pixel index along an axis of `size` pixels.
 * @param {number} size
 * @returns {number}
 */
function lastPixel(size) {
  return Math.max(0, Math.round(size) - 1);
}

/**
 * Maps a normalized coordinate onto `[0, size - 1]` device pixels.
 * @param {number} n
 * @param {number} size
 * @returns {number}
 */
function toPixel(n, size) {
  return Math.round(clamp(n * size, 0, lastPixel(size)));
}

/**
 * Converts a normalized surface pointer event into device pixel coordinates,
 * clamped to `[0, W - 1]` x `[0, H - 1]` so the right and bottom edges stay on screen.
 * Returns null when the pointer is outside the fitted image content rect.
 * @param {Partial<SurfacePointerEvent> | null | undefined} ev
 * @param {number} deviceW
 * @param {number} deviceH
 * @returns {DevicePoint | null}
 */
function surfacePointToDevice(ev, deviceW, deviceH) {
  if (!ev || typeof ev !== "object") {
    return null;
  }
  if (ev.inside === false) {
    return null;
  }
  if (typeof ev.nx !== "number" || typeof ev.ny !== "number") {
    return null;
  }
  if (!Number.isFinite(ev.nx) || !Number.isFinite(ev.ny)) {
    return null;
  }
  if (!Number.isFinite(deviceW) || !Number.isFinite(deviceH) || deviceW <= 0 || deviceH <= 0) {
    return null;
  }
  const nx = clamp(ev.nx, 0, 1);
  const ny = clamp(ev.ny, 0, 1);
  return {
    x: toPixel(nx, deviceW),
    y: toPixel(ny, deviceH),
    nx,
    ny,
    inside: true,
  };
}

/**
 * Computes the centered phone bezel layout for the screen stage.
 * @param {number} paneW
 * @param {number} paneH
 * @param {number} frameW
 * @param {number} frameH
 * @param {boolean} filmstripOpen
 * @returns {BezelLayout}
 */
function computeBezelLayout(paneW, paneH, frameW, frameH, filmstripOpen) {
  const width = Number.isFinite(paneW) && paneW > 0 ? paneW : 420;
  const height = Number.isFinite(paneH) && paneH > 0 ? paneH : 600;
  const ratio =
    Number.isFinite(frameW) && Number.isFinite(frameH) && frameW > 0 && frameH > 0
      ? frameW / frameH
      : 9 / 19.5;
  const pad = 8;
  const tray = filmstripOpen ? 164 : 0;
  const availW = Math.max(120, width - 28);
  const availH = Math.max(140, height - 18 - tray);
  const maxScreenW = availW - pad * 2;
  const maxScreenH = availH - pad * 2;
  // Fit the frame's aspect ratio inside the available box. Both sides scale together:
  // clamping one side on its own would stretch the frame and skew the bezel.
  let screenW = maxScreenW;
  let screenH = screenW / ratio;
  if (screenH > maxScreenH) {
    screenH = maxScreenH;
    screenW = screenH * ratio;
  }
  screenW = Math.max(1, Math.min(maxScreenW, Math.floor(screenW)));
  screenH = Math.max(1, Math.min(maxScreenH, Math.floor(screenH)));
  const bezelW = screenW + pad * 2;
  const bezelH = screenH + pad * 2;
  const bezelRadius = Math.round(clamp(Math.min(bezelW, bezelH) * 0.07, 12, 28));
  const screenRadius = Math.max(6, bezelRadius - 6);
  return {
    width,
    height,
    screenW,
    screenH,
    bezelW,
    bezelH,
    bezelPad: pad,
    bezelRadius,
    screenRadius,
    frameRatio: ratio,
  };
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function finiteOr0(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Classifies a pointer press-and-release as a tap, long-press, or swipe.
 * @overload
 * @param {PointerPoint} down
 * @param {PointerPoint} up
 * @param {number} elapsedMs
 * @returns {Gesture}
 */
/**
 * Returns null when either point is missing.
 * @overload
 * @param {PointerPoint | null | undefined} down
 * @param {PointerPoint | null | undefined} up
 * @param {number} elapsedMs
 * @returns {Gesture | null}
 */
/**
 * @param {PointerPoint | null | undefined} down
 * @param {PointerPoint | null | undefined} up
 * @param {number} elapsedMs
 * @returns {Gesture | null}
 */
function classifyPointerGesture(down, up, elapsedMs) {
  if (!down || typeof down !== "object" || !up || typeof up !== "object") {
    return null;
  }
  const durationMs = Number.isFinite(elapsedMs) && elapsedMs > 0 ? Math.round(elapsedMs) : 0;
  const nx1 = finiteOr0(down.nx);
  const ny1 = finiteOr0(down.ny);
  const nx2 = finiteOr0(up.nx);
  const ny2 = finiteOr0(up.ny);
  const dnx = nx2 - nx1;
  const dny = ny2 - ny1;
  const normalizedDistance = Math.sqrt(dnx * dnx + dny * dny);
  const moved = normalizedDistance > SWIPE_THRESHOLD_NORMALIZED;
  /** @type {"tap" | "long-press" | "swipe"} */
  let kind = "tap";
  if (moved) {
    kind = "swipe";
  } else if (durationMs >= LONG_PRESS_MS) {
    kind = "long-press";
  }
  return {
    kind,
    x1: finiteOr0(down.x),
    y1: finiteOr0(down.y),
    x2: finiteOr0(up.x),
    y2: finiteOr0(up.y),
    nx1,
    ny1,
    nx2,
    ny2,
    durationMs,
  };
}

/**
 * Converts a wheel or trackpad scroll over the surface into a swipe gesture.
 * The finger moves opposite the scroll delta, as a touchscreen scrolls.
 * @param {Partial<SurfaceScrollEvent> | null | undefined} ev
 * @param {number} deviceW
 * @param {number} deviceH
 * @returns {SwipeParams | null}
 */
function scrollEventToSwipe(ev, deviceW, deviceH) {
  if (!ev || typeof ev !== "object" || ev.inside === false) {
    return null;
  }
  if (!Number.isFinite(deviceW) || !Number.isFinite(deviceH) || deviceW <= 0 || deviceH <= 0) {
    return null;
  }
  const dx = typeof ev.dx === "number" && Number.isFinite(ev.dx) ? ev.dx : 0;
  const dy = typeof ev.dy === "number" && Number.isFinite(ev.dy) ? ev.dy : 0;
  if (dx === 0 && dy === 0) {
    return null;
  }
  const nx = typeof ev.nx === "number" && Number.isFinite(ev.nx) ? clamp(ev.nx, 0, 1) : 0.5;
  const ny = typeof ev.ny === "number" && Number.isFinite(ev.ny) ? clamp(ev.ny, 0, 1) : 0.5;
  const surfaceW =
    typeof ev.width === "number" && Number.isFinite(ev.width) && ev.width > 0 ? ev.width : deviceW;
  const surfaceH =
    typeof ev.height === "number" && Number.isFinite(ev.height) && ev.height > 0
      ? ev.height
      : deviceH;
  const gain = ev.precise === true ? 1.8 : 1.15;
  let deltaX = dx * (deviceW / surfaceW) * gain;
  let deltaY = dy * (deviceH / surfaceH) * gain;
  const maxDistance = Math.min(deviceW, deviceH) * 0.6;
  const magnitude = Math.sqrt(deltaX * deltaX + deltaY * deltaY);
  if (magnitude < 24) {
    if (magnitude <= 0) {
      return null;
    }
    const scale = 24 / magnitude;
    deltaX *= scale;
    deltaY *= scale;
  } else if (magnitude > maxDistance) {
    const scale = maxDistance / magnitude;
    deltaX *= scale;
    deltaY *= scale;
  }
  const maxX = lastPixel(deviceW);
  const maxY = lastPixel(deviceH);
  const x1 = toPixel(nx, deviceW);
  const y1 = toPixel(ny, deviceH);
  const x2 = Math.round(clamp(x1 - deltaX, 0, maxX));
  const y2 = Math.round(clamp(y1 - deltaY, 0, maxY));
  if (x2 === x1 && y2 === y1) {
    return null;
  }
  const durationMs = Math.round(clamp(180 + (Math.abs(x2 - x1) + Math.abs(y2 - y1)) * 0.25, 180, 420));
  return { x1, y1, x2, y2, durationMs };
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function isPrintableText(text) {
  return text.length > 0 && !/[\u0000-\u001f\u007f]/.test(text);
}

/** @type {Record<string, string>} */
const NAMED_KEYS = Object.freeze({
  Enter: "enter",
  Backspace: "backspace",
  Delete: "delete",
  Escape: "escape",
  Tab: "tab",
  ArrowUp: "dpad_up",
  ArrowDown: "dpad_down",
  ArrowLeft: "dpad_left",
  ArrowRight: "dpad_right",
  Home: "move_home",
  End: "move_end",
  PageUp: "page_up",
  PageDown: "page_down",
  " ": "space",
  Space: "space",
  Spacebar: "space",
});

/**
 * Maps a `ui.surface` key event to a type or key command for the device.
 * Handles Enter, Backspace, Delete, Escape, Tab, arrows, Home/End, PageUp/Down,
 * Space, printable text (including Windows AltGr text), and mod+a/c/x/v/z edit shortcuts.
 * @param {Partial<SurfaceKeyEvent> | null | undefined} ev
 * @returns {MappedKey | null}
 */
function mapSurfaceKeyEvent(ev) {
  if (!ev || typeof ev !== "object" || ev.kind !== "key-down") {
    return null;
  }
  const key = typeof ev.key === "string" ? ev.key : "";
  if (!key) {
    return null;
  }
  // Windows reports AltGr as Ctrl+Alt. When it produced printable text (such as
  // "@", "{" or "€" on many layouts), that is typing, not a shortcut.
  if (ev.ctrl === true && ev.alt === true && typeof ev.text === "string" && isPrintableText(ev.text)) {
    return { kind: "type", text: ev.text };
  }
  const mod = ev.mod === true || ev.meta === true || ev.ctrl === true;
  const alt = ev.alt === true;
  if (mod && !alt) {
    const letter = key.length === 1 ? key.toLowerCase() : "";
    if (letter === "a") {
      return { kind: "key", key: "selectAll" };
    }
    if (letter === "c") {
      return { kind: "key", key: "copy" };
    }
    if (letter === "x") {
      return { kind: "key", key: "cut" };
    }
    if (letter === "v") {
      return { kind: "key", key: "paste" };
    }
    if (letter === "z" && ev.shift !== true) {
      return { kind: "key", key: "undo" };
    }
    return null;
  }
  if (alt) {
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(NAMED_KEYS, key)) {
    return { kind: "key", key: NAMED_KEYS[key] };
  }
  const text = typeof ev.text === "string" ? ev.text : "";
  if (text && isPrintableText(text)) {
    return { kind: "type", text };
  }
  if (key.length === 1 && isPrintableText(key)) {
    return { kind: "type", text: key };
  }
  return null;
}

/**
 * Builds declarative `ui.canvas` shapes for active touch trails in a 100x100 viewBox.
 * Agent trails use accent tokens; human trails use success tokens; fading trails use weak ink.
 * @param {Array<Partial<TouchTrailEvent>>} trails
 * @param {number} nowMs
 * @returns {CanvasOp[]}
 */
function buildTouchTrailShapes(trails, nowMs) {
  /** @type {CanvasOp[]} */
  const shapes = [];
  if (!Array.isArray(trails) || trails.length === 0) {
    return shapes;
  }
  const now = Number.isFinite(nowMs) ? nowMs : 0;
  for (const trail of trails) {
    if (!trail || typeof trail !== "object") {
      continue;
    }
    const at = typeof trail.at === "number" && Number.isFinite(trail.at) ? trail.at : now;
    const age = now - at;
    if (age > TRAIL_LIFETIME_MS) {
      continue;
    }
    const fading = age > 520;
    /** @type {"accent" | "status-success" | "text-weaker"} */
    const color = fading
      ? "text-weaker"
      : trail.actor === "human"
        ? "status-success"
        : "accent";
    const nx = typeof trail.nx === "number" && Number.isFinite(trail.nx) ? clamp(trail.nx, 0, 1) : 0.5;
    const ny = typeof trail.ny === "number" && Number.isFinite(trail.ny) ? clamp(trail.ny, 0, 1) : 0.5;
    const x = nx * 100;
    const y = ny * 100;
    const kind = trail.kind === "swipe" || trail.kind === "long-press" || trail.kind === "tap" || trail.kind === "key"
      ? trail.kind
      : "tap";
    if (kind === "swipe" && typeof trail.nx2 === "number" && typeof trail.ny2 === "number") {
      const nx2 = clamp(trail.nx2, 0, 1);
      const ny2 = clamp(trail.ny2, 0, 1);
      const x2 = nx2 * 100;
      const y2 = ny2 * 100;
      shapes.push({
        kind: "line",
        from: [x, y],
        to: [x2, y2],
        color,
        width: 1.5,
        cap: "round",
      });
      shapes.push({
        kind: "circle",
        center: [x, y],
        radius: 2.2,
        fill: color,
      });
      const dx = x2 - x;
      const dy = y2 - y;
      const len = Math.sqrt(dx * dx + dy * dy);
      if (len > 0.5) {
        const ux = dx / len;
        const uy = dy / len;
        const headLength = 5.5;
        const headWidth = 2.8;
        const bx = x2 - ux * headLength;
        const by = y2 - uy * headLength;
        shapes.push({
          kind: "polygon",
          points: [
            [x2, y2],
            [bx - uy * headWidth, by + ux * headWidth],
            [bx + uy * headWidth, by - ux * headWidth],
          ],
          fill: color,
        });
      }
    } else if (kind === "long-press") {
      shapes.push({
        kind: "circle",
        center: [x, y],
        radius: 5.2,
        stroke: color,
        strokeWidth: 1.2,
      });
      shapes.push({
        kind: "circle",
        center: [x, y],
        radius: 2.8,
        stroke: color,
        strokeWidth: 0.8,
        dash: [2.4, 1.8],
      });
      shapes.push({
        kind: "circle",
        center: [x, y],
        radius: 1.6,
        fill: color,
      });
    } else {
      shapes.push({
        kind: "circle",
        center: [x, y],
        radius: 4.2,
        stroke: color,
        strokeWidth: 1.2,
      });
      shapes.push({
        kind: "circle",
        center: [x, y],
        radius: 1.7,
        fill: color,
      });
    }
    if (shapes.length >= 220) {
      break;
    }
  }
  return shapes;
}

module.exports = {
  LONG_PRESS_MS,
  SWIPE_THRESHOLD_NORMALIZED,
  TRAIL_LIFETIME_MS,
  buildTouchTrailShapes,
  classifyPointerGesture,
  computeBezelLayout,
  mapSurfaceKeyEvent,
  scrollEventToSwipe,
  surfacePointToDevice,
};
