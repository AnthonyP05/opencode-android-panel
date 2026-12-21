import type {
  DeviceDisplay,
  SnapshotCache,
  UiBounds,
  UiMark,
  UiNode,
} from "../../types";
import { AndroidPanelError } from "../../util/errors";

export const SNAPSHOT_TTL_MS = 45_000;

const XML_ENTITY_RE = /&(#[xX][0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g;

function decodeXmlEntities(value: string): string {
  if (!value.includes("&")) return value;
  return value.replace(XML_ENTITY_RE, (match, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        if (entity.startsWith("#x") || entity.startsWith("#X")) {
          const code = Number.parseInt(entity.slice(2), 16);
          if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
            try {
              return String.fromCodePoint(code);
            } catch {
              return match;
            }
          }
          return match;
        }
        if (entity.startsWith("#")) {
          const code = Number.parseInt(entity.slice(1), 10);
          if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
            try {
              return String.fromCodePoint(code);
            } catch {
              return match;
            }
          }
          return match;
        }
        return match;
      }
    }
  });
}

function parseBoolAttr(value: string | undefined, fallback = false): boolean {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  return fallback;
}

function parseBoundsAttr(value: string | undefined): UiBounds {
  if (!value) return { x1: 0, y1: 0, x2: 0, y2: 0 };
  const match = /\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]\s*\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]/.exec(value);
  if (!match) return { x1: 0, y1: 0, x2: 0, y2: 0 };
  return {
    x1: Number.parseInt(match[1] as string, 10),
    y1: Number.parseInt(match[2] as string, 10),
    x2: Number.parseInt(match[3] as string, 10),
    y2: Number.parseInt(match[4] as string, 10),
  };
}

function parseAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const length = attrText.length;
  let i = 0;
  while (i < length) {
    while (i < length && /\s/.test(attrText[i] as string)) i += 1;
    if (i >= length) break;
    const nameStart = i;
    while (i < length && !/[\s=/>]/.test(attrText[i] as string)) i += 1;
    const name = attrText.slice(nameStart, i);
    if (!name) {
      i += 1;
      continue;
    }
    while (i < length && /\s/.test(attrText[i] as string)) i += 1;
    if (attrText[i] !== "=") {
      // Attribute without a value.
      continue;
    }
    i += 1;
    while (i < length && /\s/.test(attrText[i] as string)) i += 1;
    const quote = attrText[i];
    if (quote === '"' || quote === "'") {
      i += 1;
      const valueStart = i;
      while (i < length && attrText[i] !== quote) i += 1;
      const raw = attrText.slice(valueStart, i);
      if (i < length) i += 1;
      attrs[name] = decodeXmlEntities(raw);
    } else {
      const valueStart = i;
      while (i < length && !/[\s>]/.test(attrText[i] as string)) i += 1;
      attrs[name] = decodeXmlEntities(attrText.slice(valueStart, i));
    }
  }
  return attrs;
}

function isEditableClass(className: string): boolean {
  return /EditText|AutoCompleteTextView|SearchAutoComplete|TextInputEditText|ExtractEditText/.test(
    className,
  );
}

function buildNode(index: number, depth: number, attrs: Record<string, string>): UiNode {
  const className = attrs["class"] ?? "";
  const shortClass = className.split(".").pop() || className || "View";
  const password = parseBoolAttr(attrs["password"]);
  let text = attrs["text"] ?? "";
  if (password && text.length > 0) text = "••••";
  const desc = attrs["content-desc"] ?? "";
  const resourceId = attrs["resource-id"] ?? "";
  const packageName = attrs["package"] ?? "";
  const bounds = parseBoundsAttr(attrs["bounds"]);
  const editable = parseBoolAttr(attrs["editable"]) || isEditableClass(className);
  return {
    index,
    depth,
    className,
    shortClass,
    text,
    desc,
    resourceId,
    packageName,
    bounds,
    clickable: parseBoolAttr(attrs["clickable"]),
    longClickable: parseBoolAttr(attrs["long-clickable"]),
    scrollable: parseBoolAttr(attrs["scrollable"]),
    checkable: parseBoolAttr(attrs["checkable"]),
    checked: parseBoolAttr(attrs["checked"]),
    editable,
    enabled: parseBoolAttr(attrs["enabled"], true),
    focused: parseBoolAttr(attrs["focused"]),
    selected: parseBoolAttr(attrs["selected"]),
    password,
  };
}

/**
 * Zero-dependency streaming XML parser for `uiautomator dump` hierarchy XML.
 * Handles quoted attributes containing `>`, self-closing and nested `<node>`
 * tags, XML entities, bounds parsing and password text masking.
 */
export function parseUiHierarchyXml(xml: string): UiNode[] {
  const nodes: UiNode[] = [];
  const openNodes: number[] = [];
  const length = xml.length;
  let i = 0;

  while (i < length) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) break;

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end < 0 ? length : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      i = end < 0 ? length : end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      i = end < 0 ? length : end + 2;
      continue;
    }
    if (xml.startsWith("</", lt)) {
      const gt = xml.indexOf(">", lt + 2);
      if (gt < 0) break;
      const name = xml.slice(lt + 2, gt).trim().toLowerCase();
      if (name === "node") openNodes.pop();
      i = gt + 1;
      continue;
    }

    // Scan to the matching `>` while respecting quoted attribute values.
    let j = lt + 1;
    let quote: string | null = null;
    while (j < length) {
      const ch = xml[j] as string;
      if (quote !== null) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      j += 1;
    }
    if (j >= length) break;
    const rawTag = xml.slice(lt + 1, j);
    i = j + 1;

    const selfClosing = /\/\s*$/.test(rawTag);
    const body = selfClosing ? rawTag.replace(/\/\s*$/, "") : rawTag;
    const nameMatch = /^\s*([A-Za-z_][A-Za-z0-9_:.-]*)/.exec(body);
    const tagName = nameMatch?.[1]?.toLowerCase();
    if (tagName !== "node") continue;

    const attrText = body.slice(nameMatch ? nameMatch[0].length : 0);
    const attrs = parseAttributes(attrText);
    const depth = openNodes.length;
    const node = buildNode(nodes.length, depth, attrs);
    nodes.push(node);
    if (!selfClosing) openNodes.push(node.index);
  }

  return nodes;
}

function hasUsableBounds(bounds: UiBounds): boolean {
  return (
    Number.isFinite(bounds.x1) &&
    Number.isFinite(bounds.y1) &&
    Number.isFinite(bounds.x2) &&
    Number.isFinite(bounds.y2) &&
    bounds.x2 > bounds.x1 &&
    bounds.y2 > bounds.y1
  );
}

function isInteractiveNode(node: UiNode): boolean {
  if (
    node.clickable ||
    node.longClickable ||
    node.checkable ||
    node.scrollable ||
    node.editable
  ) {
    return true;
  }
  const sc = node.shortClass;
  if (
    /Button|CheckBox|RadioButton|Switch|ToggleButton|EditText|AutoCompleteTextView|SearchAutoComplete|TextInputEditText|ExtractEditText|Chip|TabItem/.test(
      sc,
    )
  ) {
    return true;
  }
  return sc === "Tab" || (sc.endsWith("Tab") && !sc.endsWith("TabLayout"));
}

function roleForNode(node: UiNode, interactive: boolean): string {
  const sc = node.shortClass.toLowerCase();
  if (node.editable || /edittext|autocompletetextview|searchautocomplete|textinputedittext|extractedittext/.test(sc)) {
    return "Input";
  }
  if (/switch|togglebutton/.test(sc)) return "Switch";
  if (/checkbox/.test(sc)) return "CheckBox";
  if (/radiobutton/.test(sc)) return "RadioButton";
  if (node.shortClass === "Tab" || /tabitem|actionbartab/.test(sc) || (sc.endsWith("tab") && !sc.includes("tablayout"))) {
    return "Tab";
  }
  if (/spinner|dropdown/.test(sc)) return "Spinner";
  if (/seekbar|slider|ratingbar/.test(sc)) return "Slider";
  if (/button/.test(sc)) return "Button";
  if (node.scrollable) return "Scrollable";
  if (/image/.test(sc)) return "Image";
  if (interactive) return "Button";
  if (/text/.test(sc) || node.text.trim().length > 0) return "Text";
  return "View";
}

interface Candidate {
  node: UiNode;
  role: string;
  interactive: boolean;
  index: number;
  area: number;
}

function computeSubtreeEnds(nodes: UiNode[]): number[] {
  const ends = new Array<number>(nodes.length).fill(nodes.length);
  const stack: number[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const depth = (nodes[i] as UiNode).depth;
    while (stack.length > 0) {
      const top = stack[stack.length - 1] as number;
      if ((nodes[top] as UiNode).depth < depth) break;
      ends[stack.pop() as number] = i;
    }
    stack.push(i);
  }
  while (stack.length > 0) ends[stack.pop() as number] = nodes.length;
  return ends;
}

function findDescendantLabel(
  nodes: UiNode[],
  index: number,
  end: number,
): string | undefined {
  let firstText: string | undefined;
  let firstDesc: string | undefined;
  for (let j = index + 1; j < end; j += 1) {
    const node = nodes[j] as UiNode;
    if (!hasUsableBounds(node.bounds)) continue;
    const text = node.text.trim();
    const desc = node.desc.trim();
    if (!firstText && text) firstText = text;
    if (!firstDesc && desc) firstDesc = desc;
    if (firstText) break;
  }
  return firstText ?? firstDesc;
}

function boundsSimilar(a: UiBounds, b: UiBounds): boolean {
  return (
    Math.abs(a.x1 - b.x1) <= 2 &&
    Math.abs(a.y1 - b.y1) <= 2 &&
    Math.abs(a.x2 - b.x2) <= 2 &&
    Math.abs(a.y2 - b.y2) <= 2
  );
}

function isAncestorIndex(ancestor: number, descendant: number, subtreeEnds: number[]): boolean {
  return ancestor < descendant && descendant < (subtreeEnds[ancestor] as number);
}

export function buildUiMarks(
  nodes: UiNode[],
  display: { width: number; height: number },
): UiMark[] {
  const subtreeEnds = computeSubtreeEnds(nodes);
  const candidates: Candidate[] = [];
  const ancestorStack: Array<{ depth: number; interactive: boolean }> = [];

  const isVisibleBounds = (bounds: UiBounds): boolean => {
    if (!hasUsableBounds(bounds)) return false;
    if (bounds.x2 <= 0 || bounds.y2 <= 0) return false;
    if (display.width > 0 && bounds.x1 >= display.width) return false;
    if (display.height > 0 && bounds.y1 >= display.height) return false;
    return true;
  };

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i] as UiNode;
    while (
      ancestorStack.length > 0 &&
      (ancestorStack[ancestorStack.length - 1] as { depth: number }).depth >= node.depth
    ) {
      ancestorStack.pop();
    }
    const insideInteractiveAncestor = ancestorStack.some((entry) => entry.interactive);
    const bounds = node.bounds;
    const visible = isVisibleBounds(bounds);
    const interactive = isInteractiveNode(node);

    if (visible) {
      let labelText = node.text.trim() || node.desc.trim();

      if (interactive && !labelText) {
        const inherited = findDescendantLabel(nodes, i, subtreeEnds[i] as number);
        if (inherited) labelText = inherited;
      }

      if (!interactive) {
        // Keep readable standalone text nodes, but not masked password text or
        // text already represented by an interactive ancestor's mark.
        if (!node.text.trim() || node.password || insideInteractiveAncestor) {
          ancestorStack.push({ depth: node.depth, interactive });
          continue;
        }
      }

      let markNode = node;
      if (interactive && !node.text.trim() && !node.desc.trim() && labelText) {
        markNode = { ...node, text: labelText };
      }

      const role = roleForNode(markNode, interactive);
      const area = Math.max(0, bounds.x2 - bounds.x1) * Math.max(0, bounds.y2 - bounds.y1);
      candidates.push({ node: markNode, role, interactive, index: i, area });
    }
    ancestorStack.push({ depth: node.depth, interactive: visible && interactive });
  }

  // Deduplicate identical-bounds ancestor/descendant pairs (within 2px).
  const kept: Candidate[] = [];
  for (const candidate of candidates) {
    let merged = false;
    for (let k = 0; k < kept.length; k += 1) {
      const existing = kept[k] as Candidate;
      if (!boundsSimilar(existing.node.bounds, candidate.node.bounds)) continue;
      const related =
        isAncestorIndex(existing.index, candidate.index, subtreeEnds) ||
        isAncestorIndex(candidate.index, existing.index, subtreeEnds);
      if (!related) continue;
      if (existing.interactive && !candidate.interactive) {
        merged = true;
        break;
      }
      if (!existing.interactive && candidate.interactive) {
        kept[k] = candidate;
        merged = true;
        break;
      }
      if (existing.interactive && candidate.interactive) {
        // Keep the shallower ancestor (processed first in pre-order).
        merged = true;
        break;
      }
      // Both non-interactive text: keep the richer/labelled node, preferring existing.
      if (!existing.node.text.trim() && candidate.node.text.trim()) {
        kept[k] = candidate;
      }
      merged = true;
      break;
    }
    if (!merged) kept.push(candidate);
  }

  kept.sort((a, b) => a.index - b.index);
  return kept.map((candidate, idx) => {
    const b = candidate.node.bounds;
    return {
      label: idx + 1,
      node: candidate.node,
      center: {
        x: Math.round((b.x1 + b.x2) / 2),
        y: Math.round((b.y1 + b.y2) / 2),
      },
      role: candidate.role,
    };
  });
}

function sanitizeLabel(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/"/g, '\\"');
}

function truncateLabel(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function formatMarkLine(mark: UiMark): string {
  const node = mark.node;
  const labelRaw = node.text.trim() || node.desc.trim();
  const label = truncateLabel(sanitizeLabel(labelRaw), 80);
  const bounds = node.bounds;
  let line = `[${mark.label}] ${mark.role}`;
  if (label) line += ` "${label}"`;
  line += ` (${bounds.x1},${bounds.y1})-(${bounds.x2},${bounds.y2})`;
  if (node.resourceId) {
    const slash = node.resourceId.indexOf("/");
    const id = slash >= 0 ? node.resourceId.slice(slash + 1) : node.resourceId;
    if (id) line += ` id=${id}`;
  }
  if (!node.enabled) line += " disabled";
  const desc = node.desc.trim();
  if (desc && node.text.trim() && desc !== node.text.trim()) {
    line += ` desc="${truncateLabel(sanitizeLabel(desc), 60)}"`;
  }
  // State the agent needs to reason about toggles, tabs, focus and secrets.
  if (node.checkable) line += node.checked ? " checked" : " unchecked";
  else if (node.checked) line += " checked";
  if (node.selected) line += " selected";
  if (node.focused) line += " focused";
  if (node.password) line += " password";
  return line;
}

export function formatUiSnapshot(opts: {
  deviceName: string;
  serial: string;
  display: DeviceDisplay;
  foreground?: string;
  snapshotNumber: number;
  marks: UiMark[];
  limit?: number;
  maxChars?: number;
}): string {
  const limit =
    opts.limit !== undefined && Number.isFinite(opts.limit)
      ? Math.max(1, Math.floor(opts.limit))
      : 60;
  const maxChars =
    opts.maxChars !== undefined && Number.isFinite(opts.maxChars)
      ? Math.max(200, Math.floor(opts.maxChars))
      : 4096;

  const display = opts.display;
  const headerLines = [
    `Snapshot #${opts.snapshotNumber} - ${sanitizeLabel(opts.deviceName)} (${opts.serial})`,
    `Display ${display.width}x${display.height} @ ${display.density}dpi ${display.orientation} rot=${display.rotation}` +
      (opts.foreground ? ` | Foreground: ${sanitizeLabel(opts.foreground)}` : ""),
  ];
  const lines = [...headerLines];
  let currentLength = headerLines.join("\n").length;

  const sorted = [...opts.marks].sort((a, b) => a.label - b.label);
  const suffixFor = (remaining: number) => `… +${remaining} more elements`;
  let shown = 0;
  for (const mark of sorted) {
    if (shown >= limit) break;
    const line = formatMarkLine(mark);
    const remainingAfter = sorted.length - (shown + 1);
    const suffixLength = remainingAfter > 0 ? 1 + suffixFor(remainingAfter).length : 0;
    if (currentLength + 1 + line.length + suffixLength > maxChars) break;
    lines.push(line);
    currentLength += 1 + line.length;
    shown += 1;
  }

  const remaining = sorted.length - shown;
  if (remaining > 0) {
    const suffix = suffixFor(remaining);
    if (currentLength + 1 + suffix.length <= maxChars) {
      lines.push(suffix);
    } else if (currentLength + 1 < maxChars) {
      lines.push(suffix.slice(0, Math.max(0, maxChars - currentLength - 1)));
    }
  }

  let text = lines.join("\n");
  if (text.length > maxChars) text = text.slice(0, maxChars);
  return text;
}

function cacheKey(sessionID: string, deviceId: string): string {
  return `${sessionID}\u0000${deviceId}`;
}

export class SnapshotStore {
  private readonly entries = new Map<string, SnapshotCache>();

  save(cache: SnapshotCache): void {
    this.entries.set(cacheKey(cache.sessionID, cache.deviceId), cache);
  }

  get(sessionID: string, deviceId: string, nowMs?: number): SnapshotCache | null {
    const key = cacheKey(sessionID, deviceId);
    const cache = this.entries.get(key);
    if (!cache) return null;
    const now = nowMs ?? Date.now();
    if (now - cache.capturedAt > SNAPSHOT_TTL_MS) {
      this.entries.delete(key);
      return null;
    }
    return cache;
  }

  resolveLabel(sessionID: string, deviceId: string, label: number): UiMark {
    if (!Number.isInteger(label) || label <= 0) {
      throw new AndroidPanelError("INVALID_ARGUMENT", `Invalid snapshot label: ${String(label)}`);
    }
    const cache = this.get(sessionID, deviceId);
    if (!cache) {
      throw new AndroidPanelError(
        "SNAPSHOT_STALE",
        "UI snapshot is missing or stale; take a fresh snapshot",
      );
    }
    const mark = cache.marks.get(label);
    if (!mark) {
      throw new AndroidPanelError(
        "SNAPSHOT_STALE",
        `UI label [${label}] is not present in the current snapshot`,
      );
    }
    return mark;
  }

  resolveText(sessionID: string, deviceId: string, text: string): UiMark {
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "Text to resolve must not be empty");
    }
    const cache = this.get(sessionID, deviceId);
    if (!cache) {
      throw new AndroidPanelError(
        "SNAPSHOT_STALE",
        "UI snapshot is missing or stale; take a fresh snapshot",
      );
    }
    const normalize = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase();
    const needle = normalize(text);
    let best: UiMark | null = null;
    let bestRank = Number.POSITIVE_INFINITY;
    let bestArea = Number.POSITIVE_INFINITY;

    // Match quality wins first (exact < prefix < substring), so "Continue" is
    // never beaten by a smaller "Continue anyway"; area only breaks ties.
    for (const mark of cache.marks.values()) {
      const fields = [mark.node.text, mark.node.desc]
        .map(normalize)
        .filter((field) => field.length > 0);
      if (fields.length === 0) continue;
      let rank: number;
      if (fields.some((field) => field === needle)) rank = 0;
      else if (fields.some((field) => field.startsWith(needle))) rank = 1;
      else if (fields.some((field) => field.includes(needle))) rank = 2;
      else continue;
      const bounds = mark.node.bounds;
      const area =
        Math.max(0, bounds.x2 - bounds.x1) * Math.max(0, bounds.y2 - bounds.y1);
      if (best === null || rank < bestRank || (rank === bestRank && area < bestArea)) {
        best = mark;
        bestRank = rank;
        bestArea = area;
      }
    }

    if (!best) {
      throw new AndroidPanelError(
        "SNAPSHOT_STALE",
        `No element matching "${text.trim().slice(0, 60)}" in the current snapshot`,
      );
    }
    return best;
  }

  invalidateDevice(deviceId: string): void {
    for (const [key, cache] of this.entries) {
      if (cache.deviceId === deviceId) this.entries.delete(key);
    }
  }

  invalidateSession(sessionID: string): void {
    for (const [key, cache] of this.entries) {
      if (cache.sessionID === sessionID) this.entries.delete(key);
    }
  }
}
