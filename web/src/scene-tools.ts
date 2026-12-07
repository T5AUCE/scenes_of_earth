/** Pointer, Inspect and Marker switching for scenes, through plain buttons and keys. */
export type SceneTool = "pointer" | "inspect" | "marker";

/** A mounted toolbar; destroying it returns the pointer and removes its keys. */
export interface SceneTools {
  readonly element: HTMLElement;
  readonly tool: SceneTool;
  /** Whether Inspect and marker cards read every layer instead of only switched-on ones. */
  readonly showAllLayers: boolean;
  setTool(tool: SceneTool): void;
  /** Runs the listener on every tool change; the lens uses it to show only in Inspect. */
  subscribe(listener: (tool: SceneTool) => void): () => void;
  /** Runs the listener on every options change; the lens re-reads when it flips. */
  subscribeOptions(listener: (showAll: boolean) => void): () => void;
  /** Flip the Show all layers checkbox in the Options menu. */
  setShowAllLayers(showAll: boolean): void;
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

// The hover menu waits this long after the pointer leaves before it closes.
const OPTIONS_CLOSE_DELAY_MS = 250;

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
  const optionListeners = new Set<(showAll: boolean) => void>();
  let tool: SceneTool = "pointer";
  let showAllLayers = false;
  let isDestroyed = false;
  let menuOpen = false;
  let isPointerOver = false;
  let hoverOpened = false;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;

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

  // The Options menu holds visit-only switches with room for later settings.
  const optionsWrap = doc.createElement("div");
  optionsWrap.className = "scene-options";
  const optionsButton = doc.createElement("button");
  optionsButton.type = "button";
  optionsButton.textContent = "Options ▾";
  optionsButton.title = "Options";
  optionsButton.setAttribute("aria-haspopup", "menu");
  optionsButton.setAttribute("aria-expanded", "false");
  optionsButton.setAttribute("aria-controls", "scene-options-menu");
  const menu = doc.createElement("div");
  menu.className = "scene-options-menu";
  menu.id = "scene-options-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  const showAllItem = doc.createElement("button");
  showAllItem.type = "button";
  showAllItem.textContent = "Show all layers";
  showAllItem.setAttribute("role", "menuitemcheckbox");
  showAllItem.setAttribute("aria-checked", "false");
  showAllItem.addEventListener("click", () => setShowAllLayers(!showAllLayers));
  menu.append(showAllItem);
  optionsWrap.append(optionsButton, menu);
  element.append(optionsWrap);

  optionsButton.addEventListener("click", (event) => {
    event.stopPropagation();
    clearCloseTimer();
    if (!menuOpen) {
      hoverOpened = false;
      setMenuOpen(true);
    } else if (hoverOpened) {
      // A hover already opened the menu, so the click moves into it instead of closing it.
      hoverOpened = false;
      menuItems()[0]?.focus();
    } else {
      setMenuOpen(false);
    }
  });
  optionsButton.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "Down") {
      event.preventDefault();
      setMenuOpen(true);
      showAllItem.focus();
    }
  });
  menu.addEventListener("keydown", (event) => {
    const items = menuItems();
    const at = items.indexOf(doc.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setMenuOpen(false);
      optionsButton.focus();
    } else if (event.key === "ArrowDown" || event.key === "Down") {
      event.preventDefault();
      items[(at + 1 + items.length) % items.length]?.focus();
    } else if (event.key === "ArrowUp" || event.key === "Up") {
      event.preventDefault();
      items[(at - 1 + items.length) % items.length]?.focus();
    }
  });
  optionsWrap.addEventListener("mouseenter", () => {
    isPointerOver = true;
    clearCloseTimer();
    if (!menuOpen) {
      hoverOpened = true;
      setMenuOpen(true);
    }
  });
  optionsWrap.addEventListener("mouseleave", () => {
    isPointerOver = false;
    scheduleCloseIfIdle();
  });
  // Focus holds the menu like hover does, so keyboard users keep it while tabbing inside.
  optionsWrap.addEventListener("focusin", () => {
    clearCloseTimer();
  });
  optionsWrap.addEventListener("focusout", () => {
    scheduleCloseIfIdle();
  });
  doc.addEventListener("click", onDocumentClick);
  doc.addEventListener("keydown", onKeyDown);
  applyTool();

  return {
    element,
    get tool() {
      return tool;
    },
    get showAllLayers() {
      return showAllLayers;
    },
    setTool,
    subscribe(listener) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    subscribeOptions(listener) {
      optionListeners.add(listener);

      return () => {
        optionListeners.delete(listener);
      };
    },
    setShowAllLayers,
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
    doc.removeEventListener("click", onDocumentClick);
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    tool = "pointer";
    showAllLayers = false;
    menuOpen = false;
    listeners.clear();
    optionListeners.clear();
    doc.body?.classList.remove(INSPECT_CURSOR_CLASS, MARKER_CURSOR_CLASS);
    element.replaceChildren();
    buttons.clear();
  }

  // The cursor follows the tool, so Inspect and Marker read as crosshairs over the map.
  function applyTool() {
    doc.body?.classList.toggle(INSPECT_CURSOR_CLASS, tool === "inspect");
    doc.body?.classList.toggle(MARKER_CURSOR_CLASS, tool === "marker");
  }

  function setShowAllLayers(next: boolean) {
    if (isDestroyed || next === showAllLayers) return;

    showAllLayers = next;
    showAllItem.setAttribute("aria-checked", String(next));
    for (const listener of [...optionListeners]) listener(next);
  }

  function setMenuOpen(open: boolean) {
    if (isDestroyed || open === menuOpen) return;

    menuOpen = open;
    if (!open) hoverOpened = false;
    menu.hidden = !open;
    optionsButton.setAttribute("aria-expanded", String(open));
  }

  // The menu closes after the delay only once the pointer and focus both leave the wrapper.
  function scheduleCloseIfIdle() {
    clearCloseTimer();
    closeTimer = setTimeout(() => {
      closeTimer = null;
      if (!isPointerOver && !optionsWrap.contains(doc.activeElement)) setMenuOpen(false);
    }, OPTIONS_CLOSE_DELAY_MS);
  }

  function clearCloseTimer() {
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
  }

  function menuItems(): HTMLButtonElement[] {
    return [...menu.querySelectorAll('[role="menuitemcheckbox"]')] as HTMLButtonElement[];
  }

  // An outside click closes the menu, while clicks inside keep it open for toggling.
  function onDocumentClick(event: MouseEvent) {
    if (!menuOpen || isDestroyed) return;

    const target = event.target as Node | null;
    if (target && optionsWrap.contains(target)) return;

    setMenuOpen(false);
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.defaultPrevented) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (isEntryLocked(element)) return;
    if (menuOpen && (event.key === "Escape" || event.key === "Esc")) {
      setMenuOpen(false);
      optionsButton.focus();
      return;
    }
    if (isTypingTarget(event.target)) return;
    if (isMenuTarget(event.target)) return;
    if (isUiOpen(doc)) return;

    const key = (event.key ?? "").toLowerCase();
    if (key === "v") setTool("pointer");
    else if (key === "i") setTool("inspect");
    else if (key === "m") setTool("marker");
    else if (key === "escape") setTool("pointer");
  }

  // Tool shortcuts wait while the menu has focus, so V never fires mid-toggle.
  function isMenuTarget(target: EventTarget | null): boolean {
    if (!target || typeof target !== "object") return false;
    try {
      return optionsWrap.contains(target as Node);
    } catch {
      return false;
    }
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
