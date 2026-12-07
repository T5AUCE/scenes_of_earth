import assert from "node:assert/strict";
import { test } from "node:test";

import { Window } from "happy-dom";

import { mountSceneTools } from "./scene-tools.ts";

test("the toolbar starts on Pointer with plain labels and key hints", async (context) => {
  const setup = toolbarSetup(context);
  const buttons = toolButtons(setup);

  assert.deepEqual(
    buttons.map((button) => button.textContent),
    ["Pointer", "Inspect", "Marker"],
  );
  assert.deepEqual(
    buttons.map((button) => button.title),
    ["Pointer (V)", "Inspect (I)", "Marker (M)"],
  );
  assert.deepEqual(pressedOf(setup), [true, false, false]);
  assert.equal(setup.tools.tool, "pointer");
  assert.equal(setup.bar.getAttribute("role"), "radiogroup");
  assert.equal(optionsButton(setup).textContent, "Options ▾");
  assert.equal(showAllItem(setup).getAttribute("role"), "menuitemcheckbox");
  assert.equal(setup.tools.showAllLayers, false);
});

test("clicking a button switches the tool and the map cursor", async (context) => {
  const setup = toolbarSetup(context);
  const buttons = toolButtons(setup);

  buttons[2].dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(setup.tools.tool, "marker");
  assert.deepEqual(pressedOf(setup), [false, false, true]);
  assert.equal(setup.window.document.body.classList.contains("scene-tool-marker"), true);

  buttons[1].dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(setup.tools.tool, "inspect");
  assert.equal(setup.window.document.body.classList.contains("scene-tool-inspect"), true);
  assert.equal(setup.window.document.body.classList.contains("scene-tool-marker"), false);
});

test("the V, I and M keys switch tools and Esc returns to Pointer", async (context) => {
  const setup = toolbarSetup(context);

  pressKey(setup, "m");

  assert.equal(setup.tools.tool, "marker");

  pressKey(setup, "i");

  assert.equal(setup.tools.tool, "inspect");

  pressKey(setup, "v");

  assert.equal(setup.tools.tool, "pointer");

  pressKey(setup, "I");

  assert.equal(setup.tools.tool, "inspect");

  pressKey(setup, "Escape");

  assert.equal(setup.tools.tool, "pointer");
  assert.deepEqual(pressedOf(setup), [true, false, false]);
});

test("modifier keys keep the current tool", async (context) => {
  const setup = toolbarSetup(context);
  pressKey(setup, "m");

  for (const modifiers of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
    pressKey(setup, "v", modifiers);
    pressKey(setup, "Escape", modifiers);
  }

  assert.equal(setup.tools.tool, "marker");
});

test("typing in a field keeps its keys", async (context) => {
  const setup = toolbarSetup(context);
  const { document } = setup.window;

  for (const tag of ["input", "select", "textarea"]) {
    const field = document.createElement(tag);
    document.body.append(field);
    field.focus();
    pressKey(setup, "m");
    field.remove();
  }

  const editable = document.createElement("div");
  editable.setAttribute("contenteditable", "true");
  editable.textContent = "label";
  document.body.append(editable);
  editable.focus();
  pressKey(setup, "m");
  editable.remove();

  assert.equal(setup.tools.tool, "pointer");
});

test("an open dialog or popover keeps every key including Esc", async (context) => {
  const setup = toolbarSetup(context);
  const { document } = setup.window;
  pressKey(setup, "m");

  const dialog = document.createElement("dialog");
  dialog.setAttribute("open", "");
  document.body.append(dialog);
  pressKey(setup, "v");
  pressKey(setup, "Escape");

  assert.equal(setup.tools.tool, "marker");

  const full = document.createElement("dialog");
  full.id = "scene-full";
  full.setAttribute("open", "");
  document.body.append(full);
  dialog.removeAttribute("open");
  pressKey(setup, "v");

  assert.equal(setup.tools.tool, "marker");
  full.remove();

  const popover = document.createElement("div");
  popover.setAttribute("popover", "");
  popover.matches = () => true;
  document.body.append(popover);
  pressKey(setup, "v");

  assert.equal(setup.tools.tool, "marker");
  popover.remove();

  pressKey(setup, "v");

  assert.equal(setup.tools.tool, "pointer");
});

test("a popover matcher that throws never blocks the keys", async (context) => {
  const setup = toolbarSetup(context);
  const popover = setup.window.document.createElement("div");
  popover.setAttribute("popover", "");
  popover.matches = () => {
    throw new Error("no popover matching here");
  };
  setup.window.document.body.append(popover);

  pressKey(setup, "m");

  assert.equal(setup.tools.tool, "marker");
});

test("destroying the toolbar returns the Pointer and removes its keys", async (context) => {
  const setup = toolbarSetup(context);
  pressKey(setup, "m");

  setup.tools.destroy();

  assert.equal(setup.tools.tool, "pointer");
  assert.equal(setup.bar.childElementCount, 0);
  assert.equal(setup.window.document.body.classList.contains("scene-tool-marker"), false);

  pressKey(setup, "i");

  assert.equal(setup.tools.tool, "pointer");
});

test("the floating layer editor keeps every key and its dismissal keeps the tool", async (context) => {
  const setup = toolbarSetup(context);
  const { document } = setup.window;
  pressKey(setup, "m");

  // The shell mirrors EditorPanel: an aside that closes itself on window-level Escape.
  const editor = document.createElement("aside");
  editor.className = "layer-editor";
  editor.tabIndex = -1;
  document.body.append(editor);
  const closeOnEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;

    event.preventDefault();
    editor.remove();
  };
  setup.window.addEventListener("keydown", closeOnEscape);

  try {
    pressKey(setup, "v");
    pressKey(setup, "i");

    assert.equal(setup.tools.tool, "marker");

    editor.dispatchEvent(
      new setup.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );

    assert.equal(editor.isConnected, false);
    assert.equal(setup.tools.tool, "marker");
  } finally {
    setup.window.removeEventListener("keydown", closeOnEscape);
  }

  pressKey(setup, "v");

  assert.equal(setup.tools.tool, "pointer");
});

test("an inert toolbar and scene entry keep every key", async (context) => {
  const setup = toolbarSetup(context);

  setup.bar.setAttribute("inert", "");
  pressKey(setup, "m");

  assert.equal(setup.tools.tool, "pointer");
  setup.bar.removeAttribute("inert");

  setup.window.document.body.classList.add("scene-entering");
  pressKey(setup, "m");

  assert.equal(setup.tools.tool, "pointer");
  setup.window.document.body.classList.remove("scene-entering");

  pressKey(setup, "m");

  assert.equal(setup.tools.tool, "marker");
});

function toolbarSetup(context: { after(hook: () => void | Promise<void>): void }) {
  const window = new Window({ url: "http://localhost/" });
  context.after(() => void window.happyDOM.abort());

  const bar = window.document.createElement("div");
  window.document.body.append(bar);
  const tools = mountSceneTools(bar);

  return { window, bar, tools };
}

function toolButtons(setup: { bar: HTMLElement }) {
  return [...setup.bar.querySelectorAll("button")].filter((button) =>
    button.hasAttribute("aria-pressed"),
  );
}

function optionsButton(setup: { bar: HTMLElement }) {
  return [...setup.bar.querySelectorAll("button")].find(
    (button) => button.getAttribute("aria-haspopup") === "menu",
  )!;
}

function showAllItem(setup: { bar: HTMLElement }) {
  return setup.bar.querySelector('[role="menuitemcheckbox"]') as HTMLButtonElement;
}

function pressedOf(setup: { bar: HTMLElement }) {
  return toolButtons(setup).map((button) => button.getAttribute("aria-pressed") === "true");
}

function pressKey(
  setup: { window: Window; bar: HTMLElement },
  key: string,
  modifiers: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean } = {},
) {
  // The focused element receives the key first, as in a browser.
  const target = setup.window.document.activeElement ?? setup.bar;
  target.dispatchEvent(
    new setup.window.KeyboardEvent("keydown", { key, bubbles: true, ...modifiers }),
  );
}

test("tool changes notify subscribers once, and stopping ends them", async (context) => {
  const setup = toolbarSetup(context);
  const seen: string[] = [];
  const stop = setup.tools.subscribe((tool) => seen.push(tool));

  pressKey(setup, "i");
  pressKey(setup, "i");
  setup.tools.setTool("marker");

  assert.deepEqual(seen, ["inspect", "marker"]);

  stop();
  pressKey(setup, "v");

  assert.deepEqual(seen, ["inspect", "marker"]);
  assert.equal(setup.tools.tool, "pointer");
});

test("destroying the toolbar ends subscriptions", async (context) => {
  const setup = toolbarSetup(context);
  const seen: string[] = [];
  setup.tools.subscribe((tool) => seen.push(tool));

  setup.tools.destroy();

  assert.deepEqual(seen, []);
});

test("the Marker hint names the limit at the cap and restores after", async (context) => {
  const setup = toolbarSetup(context);
  const marker = [...setup.bar.querySelectorAll("button")].find(
    (button) => button.textContent === "Marker",
  )!;

  setup.tools.setMarkerFull(true);

  assert.equal(marker.title, "10 markers at most");

  setup.tools.setMarkerFull(false);

  assert.equal(marker.title, "Marker (M)");

  setup.tools.destroy();

  assert.doesNotThrow(() => setup.tools.setMarkerFull(true));
});

test("the Options menu toggles Show all layers with a checkbox role", async (context) => {
  const setup = toolbarSetup(context);
  const button = optionsButton(setup);
  const item = showAllItem(setup);
  const seen: boolean[] = [];
  const stop = setup.tools.subscribeOptions((showAll) => seen.push(showAll));
  const menu = setup.bar.querySelector(".scene-options-menu") as HTMLElement;

  assert.equal(menu.hidden, true);
  assert.equal(button.getAttribute("aria-expanded"), "false");
  assert.equal(item.getAttribute("aria-checked"), "false");

  button.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(menu.hidden, false);
  assert.equal(button.getAttribute("aria-expanded"), "true");

  item.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(setup.tools.showAllLayers, true);
  assert.equal(item.getAttribute("aria-checked"), "true");
  assert.deepEqual(seen, [true]);

  setup.tools.setShowAllLayers(false);

  assert.equal(setup.tools.showAllLayers, false);
  assert.equal(item.getAttribute("aria-checked"), "false");
  assert.deepEqual(seen, [true, false]);

  stop();
  item.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.deepEqual(seen, [true, false]);
  assert.equal(setup.tools.showAllLayers, true);
});

test("the Options menu closes on Escape, outside click and hover delay", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const setup = toolbarSetup(context);
  const button = optionsButton(setup);
  const item = showAllItem(setup);
  const menu = setup.bar.querySelector(".scene-options-menu") as HTMLElement;
  const wrap = setup.bar.querySelector(".scene-options") as HTMLElement;

  button.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(menu.hidden, false);

  button.dispatchEvent(new setup.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

  assert.equal(menu.hidden, true);

  button.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(menu.hidden, false);

  item.dispatchEvent(new setup.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

  assert.equal(menu.hidden, true);

  button.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(menu.hidden, false);

  setup.window.document.body.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(menu.hidden, true);

  (setup.window.document.activeElement as HTMLElement | null)?.blur?.();
  wrap.dispatchEvent(new setup.window.MouseEvent("mouseenter", { bubbles: true }));

  assert.equal(menu.hidden, false);

  wrap.dispatchEvent(new setup.window.MouseEvent("mouseleave", { bubbles: true }));

  assert.equal(menu.hidden, false);

  context.mock.timers.tick(250);

  assert.equal(menu.hidden, true);
});

test("tool shortcuts wait while the Options menu has focus", async (context) => {
  const setup = toolbarSetup(context);
  const item = showAllItem(setup);

  item.focus();
  pressKey(setup, "m");

  assert.equal(setup.tools.tool, "pointer");
});

test("a click after hover-opening focuses the menu instead of closing it", async (context) => {
  const setup = toolbarSetup(context);
  const button = optionsButton(setup);
  const item = showAllItem(setup);
  const menu = setup.bar.querySelector(".scene-options-menu") as HTMLElement;
  const wrap = setup.bar.querySelector(".scene-options") as HTMLElement;

  wrap.dispatchEvent(new setup.window.MouseEvent("mouseenter", { bubbles: true }));

  assert.equal(menu.hidden, false);

  button.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(menu.hidden, false);
  assert.equal(setup.window.document.activeElement, item);

  button.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(menu.hidden, true);
});

test("mouseleave with a focused checkbox waits for focus to leave", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const setup = toolbarSetup(context);
  const button = optionsButton(setup);
  const item = showAllItem(setup);
  const menu = setup.bar.querySelector(".scene-options-menu") as HTMLElement;
  const wrap = setup.bar.querySelector(".scene-options") as HTMLElement;

  button.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));
  item.focus();
  wrap.dispatchEvent(new setup.window.MouseEvent("mouseleave", { bubbles: true }));
  context.mock.timers.tick(250);

  assert.equal(menu.hidden, false);

  item.blur();
  item.dispatchEvent(new setup.window.FocusEvent("focusout", { bubbles: true }));
  context.mock.timers.tick(250);

  assert.equal(menu.hidden, true);
});
