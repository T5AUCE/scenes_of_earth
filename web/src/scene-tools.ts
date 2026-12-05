/** Pointer, Inspect and Marker switching for scenes, through plain buttons and keys. */
export type SceneTool = "pointer" | "inspect" | "marker";

/** A mounted toolbar; destroying it returns the pointer and removes its keys. */
export interface SceneTools {
  readonly element: HTMLElement;
  readonly tool: SceneTool;
  setTool(tool: SceneTool): void;
  /** Runs the listener on every tool change; the lens uses it to show only in Inspect. */
  subscribe(listener: (tool: SceneTool) => void): () => void;
  /** Name the marker limit on the Marker button once the scene holds that many pins. */
  setMarkerFull(isFull: boolean): void;
  destroy(): void;
}

interface ToolButton {
  id: SceneTool;
  label: string;
  key: string;
}

const TOOL_BUTTONS: ToolButton[] = [
  { id: "pointer", label: "Pointer", key: "V" },
  { id: "inspect", label: "Inspect", key: "I" },
  { id: "marker", label: "Marker", key: "M" },
];

/** The Marker hint once a click can place no more pins. */
const MARKER_FULL_TITLE = "10 markers at most";

// The body carries the active tool, so the style sheet can switch the map cursor.
const INSPECT_CURSOR_CLASS = "scene-tool-inspect";
const MARKER_CURSOR_CLASS = "scene-tool-marker";

const EDITABLE_TAG_NAMES = ["INPUT", "SELECT", "TEXTAREA"];

/**
 * Mount the in-scene toolbar into its bar and return its state and teardown. The tools only
 * switch the tool and the cursor, while the lens and the markers add their own reads.
 */
export function mountSceneTools(element: HTMLElement): SceneTools {
  const doc = element.ownerDocument;
  const buttons = new Map<SceneTool, HTMLButtonElement>();
  const listeners = new Set<(tool: SceneTool) => void>();
  let tool: SceneTool = "pointer";
  let isDestroyed = false;

  element.replaceChildren();
  element.setAttribute("role", "radiogroup");
  element.setAttribute("aria-label", "Scene tools");

  for (const { id, label, key } of TOOL_BUTTONS) {
    const button = doc.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.title = `${label} (${key})`;
    button.setAttribute("aria-pressed", id === tool ? "true" : "false");
    button.addEventListener("click", () => setTool(id));
    buttons.set(id, button);
    element.append(button);
  }

  doc.addEventListener("keydown", onKeyDown);
  applyTool();

  return {
    element,
    get tool() {
      return tool;
    },
    setTool,
    subscribe(listener) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    setMarkerFull,
    destroy,
  };

  function setTool(next: SceneTool) {
    if (isDestroyed || next === tool) return;

    tool = next;
    applyTool();
    for (const [id, button] of buttons) {
      button.setAttribute("aria-pressed", String(id === next));
    }
    for (const listener of [...listeners]) listener(next);
  }

  // At the cap the button keeps its tool but its hint names the limit instead.
  function setMarkerFull(isFull: boolean) {
    if (isDestroyed) return;

    const marker = buttons.get("marker");
    if (marker) marker.title = isFull ? MARKER_FULL_TITLE : "Marker (M)";
  }

  function destroy() {
    if (isDestroyed) return;

    isDestroyed = true;
    doc.removeEventListener("keydown", onKeyDown);
    tool = "pointer";
    listeners.clear();
    doc.body?.classList.remove(INSPECT_CURSOR_CLASS, MARKER_CURSOR_CLASS);
    element.replaceChildren();
    buttons.clear();
  }

  // The cursor follows the tool, so Inspect and Marker read as crosshairs over the map.
  function applyTool() {
    doc.body?.classList.toggle(INSPECT_CURSOR_CLASS, tool === "inspect");
    doc.body?.classList.toggle(MARKER_CURSOR_CLASS, tool === "marker");
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.defaultPrevented) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (isEntryLocked(element)) return;
    if (isTypingTarget(event.target)) return;
    if (isUiOpen(doc)) return;

    const key = (event.key ?? "").toLowerCase();
    if (key === "v") setTool("pointer");
    else if (key === "i") setTool("inspect");
    else if (key === "m") setTool("marker");
    else if (key === "escape") setTool("pointer");
  }
}

// A focused field keeps its keys, so typing V or M never switches the tool mid-word.
function isTypingTarget(target: EventTarget | null): boolean {
  const element = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
    closest?: (selectors: string) => Element | null;
  } | null;
  if (!element || typeof element !== "object") return false;
  if (typeof element.tagName === "string" && EDITABLE_TAG_NAMES.includes(element.tagName)) {
    return true;
  }
  if (element.isContentEditable) return true;

  try {
    return Boolean(element.closest?.("[contenteditable]"));
  } catch {
    return false;
  }
}

// The entry lock makes the bar inert until the reveal, so shortcuts wait for the scene.
function isEntryLocked(element: HTMLElement): boolean {
  if (element.hasAttribute("inert")) return true;

  return element.ownerDocument.body?.classList.contains("scene-entering") ?? false;
}

// Open dialogs, popovers and the layer editor keep Esc, so the tool never steals it.
function isUiOpen(doc: Document): boolean {
  if (doc.querySelector("dialog[open]")) return true;
  if (doc.querySelector("aside.layer-editor")) return true;

  for (const element of doc.querySelectorAll("[popover]")) {
    try {
      if (element.matches(":popover-open")) return true;
    } catch {
      return false;
    }
  }

  return false;
}
