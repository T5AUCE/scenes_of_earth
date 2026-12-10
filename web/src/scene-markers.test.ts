import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { mock, test } from "node:test";

import { Window } from "happy-dom";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith(".css")) {
      return { url: "data:text/javascript,export default {}", shortCircuit: true };
    }

    return next(specifier, context);
  },
});

import {
  DEFAULT_OUTLINE,
  formatDisplayParams,
  MAX_MARKERS,
  markerColor,
  markerLetter,
  parseMarkers,
} from "./display-state.ts";
import type { SceneStore } from "./scene-store.ts";
import { mountSceneTools } from "./scene-tools.ts";
import type { Bbox, LayerReading, LayerView, TimeDoc } from "./types.ts";

const { createSceneStore } = await import("./scene-store.ts");
const { insertionIndex, mountSceneMarkers } = await import("./scene-markers.ts");
import type { MarkerPin } from "./scene-markers.ts";

const BBOX: [number, number, number, number] = [33, -5, 42, 5];

test("linked markers mount pins and windows with letter, colour and name", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "base" },
      { lat: 1, lng: 38, label: "" },
    ],
  });

  assert.equal(setup.pins.length, 2);
  assert.deepEqual(
    setup.pins.map((pin) => pin.element.textContent),
    ["A", "B"],
  );
  assert.equal(setup.pins[0].element.style.backgroundColor, cssOf(markerColor(0)!));
  assert.equal(setup.pins[1].element.style.backgroundColor, cssOf(markerColor(1)!));
  assert.deepEqual(windowNames(setup.host), ["A \u2013 base", "B"]);
  assert.deepEqual(windowCoords(setup.host), ["0.0000, 37.0000", "1.0000, 38.0000"]);
  assert.deepEqual(windowRows(setup.host)[0], [["Rainfall", "12 mm", ""]]);
});

test("a Marker click adds a pin and updates the link while Pointer adds nothing", async (context) => {
  const setup = markerSetup(context, { markers: [] });
  const canvas = setup.window.document.createElement("canvas");
  setup.host.append(canvas);

  setup.tools.setTool("pointer");
  setup.map.emit("click", { lngLat: { lng: 37, lat: 0 }, originalEvent: { target: canvas } });

  assert.equal(storeMarkers(setup).length, 0);

  setup.tools.setTool("marker");
  setup.map.emit("click", { lngLat: { lng: 37, lat: 0 }, originalEvent: { target: canvas } });

  assert.deepEqual(storeMarkers(setup), [{ letter: "A", lat: 0, lng: 37, label: "" }]);
  assert.ok(linkOf(setup).includes("&markers=A~0:37"));
  assert.deepEqual(windowNames(setup.host), ["A"]);
});

test("clicks at the cap place nothing and the Marker hint names the limit", async (context) => {
  const setup = markerSetup(context, { markers: fullMarkers() });
  const canvas = setup.window.document.createElement("canvas");
  setup.host.append(canvas);

  assert.equal(markerButton(setup).title, "10 markers at most");

  setup.tools.setTool("marker");
  setup.map.emit("click", { lngLat: { lng: 37, lat: 0 }, originalEvent: { target: canvas } });

  assert.equal(storeMarkers(setup).length, MAX_MARKERS);

  deleteFirst(setup);

  assert.equal(storeMarkers(setup).length, MAX_MARKERS - 1);
  assert.equal(markerButton(setup).title, "Marker (M)");
});

test("a click on a pin never places another marker", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  setup.tools.setTool("marker");

  setup.map.emit("click", {
    lngLat: { lng: 37.001, lat: 0.001 },
    originalEvent: { target: setup.pins[0].element },
  });

  assert.equal(storeMarkers(setup).length, 1);
});

test("a click outside the bbox places nothing", async (context) => {
  const setup = markerSetup(context, { markers: [] });
  const canvas = setup.window.document.createElement("canvas");
  setup.host.append(canvas);
  setup.tools.setTool("marker");

  setup.map.emit("click", { lngLat: { lng: 0, lat: 0 }, originalEvent: { target: canvas } });

  assert.equal(storeMarkers(setup).length, 0);
});

test("pins drag only in Marker and the link follows the drag end", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });

  assert.equal(setup.pins[0].draggable, false);

  setup.tools.setTool("marker");

  assert.equal(setup.pins[0].draggable, true);

  setup.pins[0].moveTo(38, 1);
  setup.pins[0].fireDragEnd();

  assert.deepEqual(storeMarkers(setup), [{ letter: "A", lat: 1, lng: 38, label: "" }]);
  assert.ok(linkOf(setup).includes("&markers=A~1:38"));

  setup.tools.setTool("pointer");

  assert.equal(setup.pins[0].draggable, false);
});

test("a drag ending outside the bbox snaps the pin back with no link change", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const before = linkOf(setup);
  setup.tools.setTool("marker");

  setup.pins[0].moveTo(50, 1);
  setup.pins[0].fireDragEnd();

  assert.deepEqual(storeMarkers(setup), [{ letter: "A", lat: 0, lng: 37, label: "" }]);
  assert.equal(linkOf(setup), before);
  assert.deepEqual([setup.pins[0].lng, setup.pins[0].lat], [37, 0]);
});

test("an antimeridian drag outside the bbox snaps back while a valid one writes", async (context) => {
  const bbox: Bbox = [179, -5, 181, 5];
  const setup = markerSetup(context, {
    markers: [{ lat: 0, lng: 180.1, label: "" }],
    bbox,
    shift: -360,
  });
  setup.tools.setTool("marker");

  setup.pins[0].moveTo(5, 1);
  setup.pins[0].fireDragEnd();

  assert.deepEqual(storeMarkers(setup), [{ letter: "A", lat: 0, lng: 180.1, label: "" }]);
  assert.ok(Math.abs(setup.pins[0].lng - -179.9) < 1e-9);

  setup.pins[0].moveTo(-179.5, 1);
  setup.pins[0].fireDragEnd();

  assert.deepEqual(storeMarkers(setup), [{ letter: "A", lat: 1, lng: 180.5, label: "" }]);

  const token = new URLSearchParams(linkOf(setup)).get("markers") ?? "";
  assert.deepEqual(parseMarkers(token, bbox), {
    markers: [{ letter: "A", lat: 1, lng: 180.5, label: "" }],
    dropped: false,
  });
});

test("delete keeps the letters and colours of the other markers", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "" },
      { lat: 1, lng: 38, label: "" },
    ],
  });

  deleteFirst(setup);

  assert.deepEqual(storeMarkers(setup), [{ letter: "B", lat: 1, lng: 38, label: "" }]);
  assert.ok(linkOf(setup).includes("&markers=B~1:38"));
  assert.deepEqual(windowNames(setup.host), ["B"]);
  assert.equal(setup.pins[0].removed, true);
  assert.equal(setup.pins[1].removed, false);
  assert.equal(setup.pins[1].element.textContent, "B");
  assert.equal(setup.pins[1].element.style.backgroundColor, cssOf(markerColor(1)!));
});

test("a new pin takes the lowest free letter after a delete", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "" },
      { lat: 1, lng: 38, label: "" },
    ],
  });
  const canvas = setup.window.document.createElement("canvas");
  setup.host.append(canvas);

  deleteFirst(setup);
  setup.tools.setTool("marker");
  setup.map.emit("click", { lngLat: { lng: 39, lat: 2 }, originalEvent: { target: canvas } });

  assert.deepEqual(
    storeMarkers(setup).map((marker) => marker.letter),
    ["A", "B"],
  );
  assert.ok(linkOf(setup).includes("&markers=A~2:39,B~1:38"));
  assert.deepEqual(
    setup.pins.filter((pin) => !pin.removed).map((pin) => pin.element.textContent),
    ["B", "A"],
  );
});

test("the Delete key removes the focused marker", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];

  win.dispatchEvent(new setup.window.KeyboardEvent("keydown", { key: "Delete", bubbles: true }));

  assert.equal(storeMarkers(setup).length, 0);
});

test("clicking the title renames the marker and the link", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const name = setup.host.querySelector(".marker-name") as HTMLElement;
  clickName(setup, name);

  const input = setup.host.querySelector<HTMLInputElement>(".marker-rename")!;
  assert.equal(input.value, "");
  assert.equal(input.previousElementSibling?.textContent, "A \u2013");

  input.value = "home base";
  input.dispatchEvent(new setup.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

  assert.deepEqual(storeMarkers(setup), [{ letter: "A", lat: 0, lng: 37, label: "home base" }]);
  assert.ok(linkOf(setup).includes("&markers=A~0:37:home%20base"));
  assert.deepEqual(windowNames(setup.host), ["A \u2013 home base"]);
});

test("dragging from the name moves the card without renaming", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const name = setup.host.querySelector(".marker-name") as HTMLElement;
  name.dispatchEvent(
    new setup.window.PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      clientX: 50,
      clientY: 50,
      pointerId: 1,
    }),
  );
  await dragTo(setup, 120, 160);
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );

  assert.equal(setup.host.querySelector(".marker-rename"), null);
});

test("dragging from the card body over the dock docks it", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  const body = win.querySelector(".marker-coords") as HTMLElement;
  pressAt(setup, body, 500, 200);
  await dragTo(setup, 100, 500);
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );

  assert.equal(win.parentElement, setup.dock);
});

test("pressing a card button never starts a drag", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  pressAt(setup, buttonNamed(win, "Collapse"), 100, 100);

  assert.equal(setup.dock.classList.contains("marker-dock-active"), false);
});

test("pressing the resize corner never starts a drag", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  stubRect(win, 0, 0, 120);
  const body = win.querySelector(".marker-body") as HTMLElement;
  pressAt(setup, body, 260, 115);

  assert.equal(setup.dock.classList.contains("marker-dock-active"), false);

  pressAt(setup, body, 100, 100);

  assert.equal(setup.dock.classList.contains("marker-dock-active"), true);
});

test("clicking the card body selects it without moving it", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  const body = win.querySelector(".marker-coords") as HTMLElement;
  const { left, top } = win.style;
  pressAt(setup, body, 100, 100);
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );
  body.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(win.classList.contains("marker-selected"), true);
  assert.equal(win.style.left, left);
  assert.equal(win.style.top, top);
  assert.equal(setup.host.querySelector(".marker-rename"), null);
});

test("pressing the card body before a drag never starts the rename", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const body = setup.windows[0].querySelector(".marker-coords") as HTMLElement;
  pressAt(setup, body, 50, 50);
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );

  assert.equal(setup.host.querySelector(".marker-rename"), null);
});

test("pressing Enter on the focused name starts the rename", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const name = setup.host.querySelector(".marker-name") as HTMLElement;
  name.dispatchEvent(new setup.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

  assert.ok(setup.host.querySelector(".marker-rename"));
});

test("a renamed title keeps its own letter after other markers are deleted", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "" },
      { lat: 1, lng: 38, label: "" },
    ],
  });
  deleteFirst(setup);
  clickName(setup, setup.host.querySelector(".marker-name") as HTMLElement);

  const input = setup.host.querySelector<HTMLInputElement>(".marker-rename")!;
  input.value = "Camp";
  input.dispatchEvent(new setup.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

  assert.deepEqual(windowNames(setup.host), ["B \u2013 Camp"]);
  assert.equal(setup.pins[1].element.textContent, "B");
});

test("clearing a name returns the title to the bare letter", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "Camp" }] });
  clickName(setup, setup.host.querySelector(".marker-name") as HTMLElement);

  const input = setup.host.querySelector<HTMLInputElement>(".marker-rename")!;
  assert.equal(input.value, "Camp");
  input.value = "  ";
  input.dispatchEvent(new setup.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

  assert.deepEqual(windowNames(setup.host), ["A"]);
});

test("only an unnamed title carries the add-name cue class", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "" },
      { lat: 1, lng: 38, label: "Camp" },
    ],
  });
  const names = [...setup.host.querySelectorAll(".marker-name")];

  assert.deepEqual(
    names.map((name) => name.classList.contains("marker-unnamed")),
    [true, false],
  );
});

test("a long renamed label leaves the pin text as the single letter", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const name = setup.host.querySelector(".marker-name") as HTMLElement;
  clickName(setup, name);

  const input = setup.host.querySelector<HTMLInputElement>(".marker-rename")!;
  input.value = "a very long marker name that must stay out of the pin";
  input.dispatchEvent(new setup.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

  assert.equal(setup.pins[0].element.textContent, "A");
  assert.ok(setup.pins[0].element.title.endsWith(storeMarkers(setup)[0].label));
});

test("a long rename keeps 32 characters without splitting the emoji", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const name = setup.host.querySelector(".marker-name") as HTMLElement;
  clickName(setup, name);

  const input = setup.host.querySelector<HTMLInputElement>(".marker-rename")!;
  input.value = `${"x".repeat(31)}😀${"y".repeat(10)}`;
  input.dispatchEvent(new setup.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

  assert.equal(storeMarkers(setup)[0].label, `${"x".repeat(31)}😀`);
});

test("docked windows stack under the toolbar and undock back to floating", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  const dockButton = [...win.querySelectorAll("button")].find(
    (button) => button.textContent === "Dock",
  )!;

  assert.equal(win.parentElement, setup.host);
  assert.equal(setup.dock.hidden, true);

  dockButton.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(win.parentElement, setup.dock);
  assert.equal(setup.dock.hidden, false);
  assert.equal(dockButton.textContent, "Undock");

  dockButton.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(win.parentElement, setup.host);
  assert.equal(setup.dock.hidden, true);
});

test("collapse hides the rows and expand shows them again", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  const collapse = [...win.querySelectorAll("button")].find(
    (button) => button.textContent === "Collapse",
  )!;

  collapse.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal((win.querySelector(".marker-body") as HTMLElement).hidden, true);
  assert.equal(collapse.textContent, "Expand");

  collapse.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal((win.querySelector(".marker-body") as HTMLElement).hidden, false);
});

test("a Pointer click on a pin brings its window forward and expands it", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  const collapse = [...win.querySelectorAll("button")].find(
    (button) => button.textContent === "Collapse",
  )!;
  collapse.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  setup.pins[0].element.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal((win.querySelector(".marker-body") as HTMLElement).hidden, false);
});

test("hovering a window highlights its pin and hovering a pin highlights its window", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];

  win.dispatchEvent(new setup.window.MouseEvent("mouseenter", { bubbles: true }));

  assert.equal(setup.pins[0].element.classList.contains("marker-highlight"), true);

  win.dispatchEvent(new setup.window.MouseEvent("mouseleave", { bubbles: true }));
  setup.pins[0].element.dispatchEvent(new setup.window.MouseEvent("mouseenter", { bubbles: true }));

  assert.equal(win.classList.contains("marker-highlight"), true);

  setup.pins[0].element.dispatchEvent(new setup.window.MouseEvent("mouseleave", { bubbles: true }));

  assert.equal(win.classList.contains("marker-highlight"), false);
});

test("windows reuse the lens rows at the finest detail and follow the step", async (context) => {
  const seen: (string | undefined)[] = [];
  const setup = markerSetup(context, {
    markers: [{ lat: 0, lng: 37, label: "" }],
    readout: (_lng, _lat, options) => {
      seen.push(options?.detail);
      return { title: "Terrain", text: "1,234", unit: "m", sourceNote: null };
    },
    series: true,
  });

  assert.deepEqual(seen, ["finest"]);
  assert.deepEqual(windowRows(setup.host)[0], [["Terrain", "1,234 m", ""]]);

  setup.step = "2026-10";
  setup.markers.refresh();

  assert.deepEqual(seen, ["finest", "finest"]);
  assert.equal(stepText(setup.host), "2026-10");
});

test("static rows read once per position while series rows follow every step", async (context) => {
  let staticCalls = 0;
  let seriesCalls = 0;
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }], readout: null });
  setup.views.push(
    fieldView(() => {
      staticCalls += 1;
      return { title: "Terrain", text: "1,234", unit: "m", sourceNote: null };
    }),
    fieldView(() => {
      seriesCalls += 1;
      return { title: "Rainfall", text: "12", unit: "mm", sourceNote: null };
    }, SERIES_TIME),
  );
  setup.markers.refresh();

  assert.equal(staticCalls, 1);
  assert.equal(seriesCalls, 1);

  setup.step = "2026-10";
  setup.markers.refresh();
  setup.markers.refresh();

  assert.equal(staticCalls, 1);
  assert.equal(seriesCalls, 3);
  assert.deepEqual(windowRows(setup.host)[0], [
    ["Terrain", "1,234 m", ""],
    ["Rainfall", "12 mm", ""],
  ]);

  setup.tools.setTool("marker");
  setup.pins[0].moveTo(38, 1);
  setup.pins[0].fireDragEnd();

  assert.equal(staticCalls, 2);
  assert.equal(seriesCalls, 4);
});

test("a card the user resizes re-clamps into the free map area", async (context) => {
  const ro = installResizeObserver(context);
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  setup.window.innerWidth = 700;

  dragWindow(setup, win, 500, 0);

  assert.equal(win.style.left, "408px");

  stubRect(win, 408, 84, 200);
  pressAt(setup, win, 670, 280);
  stubSize(win, 500, 200);
  ro.fire(win);

  assert.equal(win.style.left, "192px");
});

test("content growing in a floating card never moves it", async (context) => {
  const ro = installResizeObserver(context);
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  setup.window.innerWidth = 700;
  dragWindow(setup, win, 500, 600);
  const { left, top } = win.style;

  stubSize(win, 264, 900);
  ro.fire(win);

  assert.deepEqual([win.style.left, win.style.top], [left, top]);
});

test("a viewport resize still clamps floating cards", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  dragWindow(setup, win, 500, 0);

  assert.equal(win.style.left, "408px");

  setup.window.innerWidth = 500;
  setup.window.dispatchEvent(new setup.window.Event("resize"));

  assert.equal(win.style.left, "228px");
});

test("resizing observes every floating window and stops on destroy", async (context) => {
  const ro = installResizeObserver(context);
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "" },
      { lat: 1, lng: 38, label: "" },
    ],
  });

  assert.equal(ro.count(), 2);

  setup.markers.destroy();

  assert.ok(ro.allDisconnected());
});

test("Escape cancels a drag back to its start", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  dragStart(setup, win, 100, 100);
  await dragTo(setup, 500, 200);

  assert.equal(win.style.left, "408px");

  setup.window.document.dispatchEvent(
    new setup.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }),
  );

  assert.equal(win.style.left, "8px");
  assert.equal(win.style.top, "84px");
  assert.equal(setup.dock.classList.contains("marker-dock-active"), false);
});

test("pointer cancellation and window blur cancel a drag", async (context) => {
  for (const end of ["pointercancel", "blur"] as const) {
    const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
    const win = setup.windows[0];
    dragStart(setup, win, 100, 100);
    await dragTo(setup, 500, 200);

    assert.equal(win.style.left, "408px");

    if (end === "blur") setup.window.dispatchEvent(new setup.window.Event("blur"));
    else {
      setup.window.document.dispatchEvent(
        new setup.window.PointerEvent("pointercancel", { bubbles: true, pointerId: 1 }),
      );
    }

    assert.equal(win.style.left, "8px");
    assert.equal(win.classList.contains("marker-lifted"), false);
    assert.equal(setup.dock.classList.contains("marker-dock-active"), false);
  }
});

test("deleting a dragged card over an empty dock clears the drop zone and hides the dock", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  dragStart(setup, win, 500, 200);
  await dragTo(setup, 100, 200);

  assert.equal(setup.dock.classList.contains("marker-dock-sliding"), true);

  deleteFirst(setup);

  assert.equal(setup.dock.classList.contains("marker-dock-sliding"), false);
  assert.equal(setup.dock.classList.contains("marker-dock-active"), false);
  assert.equal(setup.dock.hidden, true);
});

test("a docked card follows the pointer out of the dock by its grab offset", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  dockByButton(setup, win);
  stubRect(win, 8, 100, 80);

  dragStart(setup, win, 100, 120);
  await dragTo(setup, 500, 220);

  assert.equal(win.style.left, "408px");
  assert.equal(win.style.top, "200px");
  assert.equal(win.style.width, "264px");
  assert.equal(win.classList.contains("marker-lifted"), true);

  await dragTo(setup, 520, 240);

  assert.equal(win.style.left, "428px");
  assert.equal(win.style.top, "220px");

  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );
});

test("dragging a docked card out undocks it without the button", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  dockByButton(setup, win);
  stubRect(win, 8, 100, 80);

  dragStart(setup, win, 100, 120);
  await dragTo(setup, 600, 320);
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );

  assert.equal(win.parentElement, setup.host);
  assert.equal(win.classList.contains("marker-docked"), false);
  assert.equal(win.classList.contains("marker-lifted"), false);
  assert.equal(win.style.left, "508px");
  assert.equal(win.style.top, "300px");
  assert.equal(win.style.width, "");
  assert.equal(buttonNamed(win, "Dock").textContent, "Dock");
});

test("docking resets a resized floating scale to the fixed one", async (context) => {
  const ro = installResizeObserver(context);
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  stubSize(win, 320, 200);
  ro.fire(win);

  assert.equal(win.style.getPropertyValue("--marker-scale"), "1.2121212121212122");

  const dockButton = [...win.querySelectorAll("button")].find(
    (button) => button.textContent === "Dock",
  )!;
  dockButton.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(win.classList.contains("marker-docked"), true);
  assert.equal(win.style.getPropertyValue("--marker-scale"), "1");
});

test("a drop after reordering follows the displayed dock order", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "A" },
      { lat: 1, lng: 38, label: "B" },
      { lat: 2, lng: 39, label: "C" },
    ],
  });
  const [first, second, third] = setup.windows;
  for (const win of [second, first]) {
    const dockButton = [...win.querySelectorAll("button")].find(
      (button) => button.textContent === "Dock",
    )!;
    dockButton.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));
  }

  assert.deepEqual([...setup.dock.children], [second, first]);

  stubRect(second, 0, 0, 40);
  stubRect(first, 0, 48, 40);

  const head = third.querySelector(".marker-head") as HTMLElement;
  head.dispatchEvent(
    new setup.window.PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      clientX: 500,
      clientY: 200,
      pointerId: 1,
    }),
  );
  await dragTo(setup, 100, 60);

  assert.equal(second.style.transform, "");
  assert.equal(first.style.transform, "translateY(168px)");

  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );

  assert.deepEqual([...setup.dock.children], [second, third, first]);
  assert.equal(first.style.transform, "");
});

test("a drag holds pointer capture and releases it on drop", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  const head = win.querySelector(".marker-head") as HTMLElement;

  head.dispatchEvent(
    new setup.window.PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      clientX: 100,
      clientY: 100,
      pointerId: 1,
    }),
  );

  assert.equal(head.hasPointerCapture(1), true);

  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointermove", {
      bubbles: true,
      clientX: 500,
      clientY: 200,
      pointerId: 1,
    }),
  );
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );

  assert.equal(head.hasPointerCapture(1), false);
  assert.equal(setup.dock.classList.contains("marker-dock-active"), false);
});

test("deleting a marker mid-drag removes its document handlers", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  const documentHandlers = trackDocumentHandlers(setup);

  dragStart(setup, win, 100, 100);

  assert.deepEqual(documentHandlers.added, [
    "pointermove",
    "pointerup",
    "pointercancel",
    "keydown",
  ]);

  deleteFirst(setup);

  assert.deepEqual(documentHandlers.removed, [
    "pointermove",
    "pointerup",
    "pointercancel",
    "keydown",
  ]);
  assert.deepEqual(documentHandlers.added, [
    "pointermove",
    "pointerup",
    "pointercancel",
    "keydown",
  ]);
});

test("destroying the scene mid-drag removes its document handlers", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  const documentHandlers = trackDocumentHandlers(setup);

  dragStart(setup, win, 100, 100);
  setup.markers.destroy();

  assert.deepEqual(documentHandlers.removed, [
    "pointermove",
    "pointerup",
    "pointercancel",
    "keydown",
  ]);
  assert.equal(setup.host.querySelector(".marker-window"), null);
});

test("a late tile re-reads the window through its ready signal", async (context) => {
  let reading: LayerReading | null = {
    title: "Terrain",
    text: "Loading",
    unit: "",
    sourceNote: null,
  };
  let signal: (() => void) | null = null;
  const setup = markerSetup(context, {
    markers: [{ lat: 0, lng: 37, label: "" }],
    readout: (_lng, _lat, options) => {
      signal = options?.onReady ?? null;
      return reading;
    },
  });

  assert.deepEqual(windowRows(setup.host)[0], [["Terrain", "Loading", ""]]);

  reading = { title: "Terrain", text: "1,234", unit: "m", sourceNote: null };
  signal!();
  signal = null;

  assert.deepEqual(windowRows(setup.host)[0], [["Terrain", "1,234 m", ""]]);
});

test("a window without drawn views says Outside the area", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }], readout: null });

  assert.deepEqual(windowRows(setup.host), [[]]);
  assert.equal(emptyText(setup.host), "Outside the area");
});

test("a reused reading never leaks into the rows before a refresh", async (context) => {
  const shared: LayerReading = { title: "Rainfall", text: "12", unit: "mm", sourceNote: null };
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  setup.views.length = 0;
  setup.views.push(fieldView(() => shared, SERIES_TIME));

  setup.markers.refresh();
  shared.text = "99";

  assert.deepEqual(windowRows(setup.host)[0], [["Rainfall", "12 mm", ""]]);

  setup.markers.refresh();

  assert.deepEqual(windowRows(setup.host)[0], [["Rainfall", "99 mm", ""]]);
});

test("pins share the scene's world copy and drags convert back", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }], shift: -360 });

  assert.equal(setup.pins[0].lng, 37 - 360);
  assert.equal(setup.pins[0].lat, 0);

  setup.tools.setTool("marker");
  setup.pins[0].moveTo(38 - 360, 1);
  setup.pins[0].fireDragEnd();

  assert.deepEqual(storeMarkers(setup), [{ letter: "A", lat: 1, lng: 38, label: "" }]);
});

test("destroy removes the pins, windows and dock entries", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  const dockButton = [...win.querySelectorAll("button")].find(
    (button) => button.textContent === "Dock",
  )!;
  dockButton.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  setup.markers.destroy();

  assert.equal(setup.pins[0].removed, true);
  assert.equal(setup.host.querySelector(".marker-window"), null);
  assert.equal(setup.dock.childElementCount, 0);
  assert.equal(markerButton(setup).title, "Marker (M)");
});

test("a pin click selects its card, expands it and clears on empty map", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  const collapse = [...win.querySelectorAll("button")].find(
    (button) => button.textContent === "Collapse",
  )!;
  collapse.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal((win.querySelector(".marker-body") as HTMLElement).hidden, true);

  setup.pins[0].element.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(win.classList.contains("marker-selected"), true);
  assert.equal(setup.pins[0].element.classList.contains("marker-selected"), true);
  assert.equal((win.querySelector(".marker-body") as HTMLElement).hidden, false);

  setup.map.emit("click", {
    lngLat: { lng: 38, lat: 1 },
    originalEvent: { target: setup.window.document.createElement("canvas") },
  });

  assert.equal(win.classList.contains("marker-selected"), false);
});

test("clicking the card itself selects it", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "" },
      { lat: 1, lng: 38, label: "" },
    ],
  });
  const [first, second] = setup.windows;

  first.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(first.classList.contains("marker-selected"), true);

  second.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(first.classList.contains("marker-selected"), false);
  assert.equal(second.classList.contains("marker-selected"), true);
});

test("docked cards keep the fixed width with a height that fits", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "" },
      { lat: 1, lng: 38, label: "" },
    ],
  });
  for (const win of setup.windows) {
    const dockButton = [...win.querySelectorAll("button")].find(
      (button) => button.textContent === "Dock",
    )!;
    dockButton.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));
  }

  assert.equal(setup.dock.hidden, false);

  for (const win of setup.windows) {
    assert.equal(win.classList.contains("marker-docked"), true);
    assert.equal(win.style.width, "");
    assert.equal(win.style.getPropertyValue("--marker-scale"), "1");
  }
});

test("undocking returns the default floating size", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];

  win.style.width = "320px";
  const dockButton = [...win.querySelectorAll("button")].find(
    (button) => button.textContent === "Dock",
  )!;
  dockButton.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(win.style.width, "");

  const undockButton = [...win.querySelectorAll("button")].find(
    (button) => button.textContent === "Undock",
  )!;
  undockButton.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(win.classList.contains("marker-docked"), false);
  assert.equal(win.style.width, "");
});

test("dragging outlines the dock as a drop zone until the drop", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];

  assert.equal(setup.dock.hidden, true);

  const head = win.querySelector(".marker-head") as HTMLElement;
  head.dispatchEvent(
    new setup.window.PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      clientX: 500,
      clientY: 200,
      pointerId: 1,
    }),
  );

  assert.equal(setup.dock.hidden, false);
  assert.equal(setup.dock.classList.contains("marker-dock-active"), true);

  await dragTo(setup, 100, 200);

  assert.equal(win.classList.contains("marker-lifted"), true);

  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );

  assert.equal(win.parentElement, setup.dock);
  assert.equal(win.classList.contains("marker-lifted"), false);
  assert.equal(setup.dock.classList.contains("marker-dock-active"), false);
});

test("insertionIndex finds the dock slot between cards and at the ends", () => {
  assert.equal(insertionIndex([], 100), 0);
  assert.equal(
    insertionIndex(
      [
        { top: 0, bottom: 40 },
        { top: 48, bottom: 88 },
      ],
      -10,
    ),
    0,
  );
  assert.equal(
    insertionIndex(
      [
        { top: 0, bottom: 40 },
        { top: 48, bottom: 88 },
      ],
      44,
    ),
    1,
  );
  assert.equal(
    insertionIndex(
      [
        { top: 0, bottom: 40 },
        { top: 48, bottom: 88 },
      ],
      200,
    ),
    2,
  );
});

test("dragging a floating card over the dock docks it in the gap", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "" },
      { lat: 1, lng: 38, label: "" },
    ],
  });
  const [first, second] = setup.windows;
  const dockFirst = [...first.querySelectorAll("button")].find(
    (button) => button.textContent === "Dock",
  )!;
  dockFirst.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(first.parentElement, setup.dock);
  assert.equal(second.parentElement, setup.host);

  const head = second.querySelector(".marker-head") as HTMLElement;
  head.dispatchEvent(
    new setup.window.PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      clientX: 500,
      clientY: 200,
      pointerId: 1,
    }),
  );
  await dragTo(setup, 100, 500);
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );

  assert.equal(second.parentElement, setup.dock);
});

test("hovering the dock reads cached slots and never measures the cards again", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "A" },
      { lat: 1, lng: 38, label: "B" },
      { lat: 2, lng: 39, label: "C" },
    ],
  });
  const [first, second, third] = setup.windows;
  dockByButton(setup, first);
  dockByButton(setup, second);
  const firstReads = stubRect(first, 8, 0, 40);
  const secondReads = stubRect(second, 8, 48, 40);

  dragStart(setup, third, 500, 200);
  const readsAtStart = firstReads.count + secondReads.count;
  await dragTo(setup, 100, 10);

  assert.equal(first.style.transform, "translateY(168px)");
  assert.equal(second.style.transform, "translateY(168px)");

  await dragTo(setup, 100, 60);

  assert.equal(first.style.transform, "");
  assert.equal(second.style.transform, "translateY(168px)");

  await dragTo(setup, 100, 400);

  assert.equal(second.style.transform, "");
  assert.equal(firstReads.count + secondReads.count, readsAtStart);
});

test("the gap opens over the dock and closes over the free map", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "A" },
      { lat: 1, lng: 38, label: "B" },
    ],
  });
  const [first, second] = setup.windows;
  dockByButton(setup, first);
  stubRect(first, 8, 0, 40);

  dragStart(setup, second, 500, 200);
  await dragTo(setup, 100, 5);

  assert.equal(first.style.transform, "translateY(168px)");

  await dragTo(setup, 700, 5);

  assert.equal(first.style.transform, "");

  await dragTo(setup, 100, 5);

  assert.equal(first.style.transform, "translateY(168px)");
});

test("dropping on the gap docks the card at that index", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "A" },
      { lat: 1, lng: 38, label: "B" },
      { lat: 2, lng: 39, label: "C" },
    ],
  });
  const [first, second, third] = setup.windows;
  dockByButton(setup, first);
  dockByButton(setup, second);
  stubRect(first, 8, 0, 40);
  stubRect(second, 8, 48, 40);

  dragStart(setup, third, 500, 200);
  await dragTo(setup, 100, 10);
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );

  assert.deepEqual([...setup.dock.children], [third, first, second]);
  assert.equal(third.classList.contains("marker-docked"), true);
  assert.equal(third.style.width, "");
});

test("Escape returns a docked card to its slot", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "A" },
      { lat: 1, lng: 38, label: "B" },
    ],
  });
  const [first, second] = setup.windows;
  dockByButton(setup, first);
  dockByButton(setup, second);
  stubRect(first, 8, 0, 40);
  stubRect(second, 8, 48, 40);

  dragStart(setup, first, 100, 10);
  await dragTo(setup, 100, 200);

  assert.equal(first.classList.contains("marker-lifted"), true);

  setup.window.document.dispatchEvent(
    new setup.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }),
  );

  assert.deepEqual([...setup.dock.children], [first, second]);
  assert.equal(first.classList.contains("marker-docked"), true);
  assert.equal(first.classList.contains("marker-lifted"), false);
  assert.equal(first.style.left, "");
  assert.equal(first.style.width, "");
  assert.equal(second.style.transform, "");
});

test("the dragged card stays in its place in the DOM while it moves", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "A" },
      { lat: 1, lng: 38, label: "B" },
    ],
  });
  const [first, second] = setup.windows;
  dockByButton(setup, first);
  dockByButton(setup, second);
  stubRect(first, 8, 0, 40);
  stubRect(second, 8, 48, 40);
  const hostChildren = [...setup.host.children];
  const dockChildren = [...setup.dock.children];

  dragStart(setup, first, 100, 10);
  for (const [x, y] of [
    [100, 20],
    [100, 120],
    [700, 300],
    [100, 60],
  ]) {
    await dragTo(setup, x, y);

    assert.deepEqual([...setup.dock.children], dockChildren);
    assert.deepEqual([...setup.host.children], hostChildren);
  }

  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );
});

test("the selection pulse leaves the transform to the gap and the glide", () => {
  const sheet = readFileSync(new URL("./style.css", import.meta.url), "utf8");
  const keyframes = /@keyframes marker-pulse\s*\{[\s\S]*?\n\}/.exec(sheet)?.[0] ?? "";

  assert.match(keyframes, /scale:/);
  assert.doesNotMatch(keyframes, /transform/);
});

test("a new drag ends the glide of a card that has just dropped", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "A" },
      { lat: 1, lng: 38, label: "B" },
    ],
  });
  const [first, second] = setup.windows;
  dockByButton(setup, first);
  stubRect(first, 8, 0, 40);
  stubRect(second, 8, 300, 40);

  dragStart(setup, second, 500, 200);
  await dragTo(setup, 100, 10);
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );

  assert.match(second.style.transform, /^translate\(/);

  dragStart(setup, second, 100, 300);

  assert.equal(second.style.transform, "");
  assert.equal(second.classList.contains("marker-glide"), false);

  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );
});

test("a cancelled glide transition clears its class and listeners", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "A" },
      { lat: 1, lng: 38, label: "B" },
    ],
  });
  const [first, second] = setup.windows;
  dockByButton(setup, first);
  stubRect(first, 8, 0, 40);
  stubRect(second, 8, 300, 40);

  dragStart(setup, second, 500, 200);
  await dragTo(setup, 100, 10);
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );
  await new Promise<void>((resolve) => setup.window.requestAnimationFrame(() => resolve()));

  assert.equal(second.classList.contains("marker-glide"), true);

  // happy-dom drops the property name from the event init, so the test sets it itself.
  const cancelTransition = (propertyName: string) => {
    const event = new setup.window.Event("transitioncancel");
    Object.defineProperty(event, "propertyName", { value: propertyName });
    second.dispatchEvent(event);
  };
  cancelTransition("width");
  cancelTransition("height");

  assert.equal(second.classList.contains("marker-glide"), true);

  cancelTransition("transform");

  assert.equal(second.classList.contains("marker-glide"), false);
});

test("reduced motion drops a card into its slot without a glide", async (context) => {
  const previous = (globalThis as Record<string, unknown>).matchMedia;
  context.after(() => {
    if (previous === undefined) Reflect.deleteProperty(globalThis, "matchMedia");
    else (globalThis as Record<string, unknown>).matchMedia = previous;
  });
  (globalThis as Record<string, unknown>).matchMedia = () => ({ matches: true });
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "A" },
      { lat: 1, lng: 38, label: "B" },
    ],
  });
  const [first, second] = setup.windows;
  dockByButton(setup, first);
  stubRect(first, 8, 0, 40);
  stubRect(second, 8, 300, 40);

  dragStart(setup, second, 500, 200);
  await dragTo(setup, 100, 10);
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );
  await new Promise<void>((resolve) => setup.window.requestAnimationFrame(() => resolve()));

  assert.equal(second.style.transform, "");
  assert.equal(second.classList.contains("marker-glide"), false);
});

test("scrolling the dock mid-drag picks the slot under the pointer in the scrolled list", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "A" },
      { lat: 1, lng: 38, label: "B" },
      { lat: 2, lng: 39, label: "C" },
    ],
  });
  const [first, second, third] = setup.windows;
  dockByButton(setup, first);
  dockByButton(setup, second);
  stubRect(first, 8, 0, 40);
  stubRect(second, 8, 48, 40);

  dragStart(setup, third, 500, 200);
  await dragTo(setup, 100, 10);

  assert.equal(first.style.transform, "translateY(168px)");

  setup.dock.scrollTop = 48;
  setup.dock.dispatchEvent(new setup.window.Event("scroll"));
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );

  assert.deepEqual([...setup.dock.children], [first, third, second]);
});

test("the gap pads the dock bottom by the slide and drop clears it", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "A" },
      { lat: 1, lng: 38, label: "B" },
    ],
  });
  const [first, second] = setup.windows;
  dockByButton(setup, first);
  stubRect(first, 8, 0, 40);

  dragStart(setup, second, 500, 200);
  await dragTo(setup, 100, 5);

  assert.equal(setup.dock.style.paddingBottom, "168px");

  await dragTo(setup, 700, 5);

  assert.equal(setup.dock.style.paddingBottom, "");

  await dragTo(setup, 100, 5);
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );

  assert.equal(setup.dock.style.paddingBottom, "");
});

test("the dock never scrolls sideways", () => {
  const sheet = readFileSync(new URL("./style.css", import.meta.url), "utf8");
  const dockRule = /\n#marker-dock \{[^}]*\}/.exec(sheet)?.[0] ?? "";

  assert.match(dockRule, /overflow-x:\s*hidden/);
  assert.match(dockRule, /scrollbar-gutter:\s*stable/);
  assert.match(dockRule, /width:\s*fit-content/);
});

test("a tall floating card opens a gap as tall as its docked height", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "A" },
      { lat: 1, lng: 38, label: "B" },
    ],
  });
  const [first, second] = setup.windows;
  Object.defineProperty(setup.window.HTMLElement.prototype, "offsetHeight", {
    get(this: HTMLElement) {
      return this.classList.contains("marker-docked") ? 90 : 0;
    },
    configurable: true,
  });
  dockByButton(setup, first);
  stubRect(first, 8, 0, 40);
  stubSize(second, 264, 400);

  dragStart(setup, second, 500, 200);
  await dragTo(setup, 100, 5);

  assert.equal(first.style.transform, "translateY(98px)");
});

test("a reading that is pending keeps its last value, and an explicit No data replaces it", async (context) => {
  let temperature: LayerReading | null = {
    title: "Temperature",
    text: "21",
    unit: "°C",
    sourceNote: "from the previous month",
  };
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }], readout: null });
  setup.views.push(
    fieldView(() => ({ title: "Rainfall", text: "12", unit: "mm", sourceNote: null }), SERIES_TIME),
    fieldView(() => temperature, SERIES_TIME),
  );
  setup.markers.refresh();

  temperature = null;
  setup.markers.refresh();

  assert.deepEqual(windowRows(setup.host)[0], [
    ["Rainfall", "12 mm", ""],
    ["Temperature", "21 °C", "from the previous month"],
  ]);
  assert.equal(emptyText(setup.host), null);

  temperature = { title: "Temperature", text: "No data", unit: "", sourceNote: null };
  setup.markers.refresh();

  assert.deepEqual(windowRows(setup.host)[0], [
    ["Rainfall", "12 mm", ""],
    ["Temperature", "No data", ""],
  ]);

  temperature = { title: "Temperature", text: "22", unit: "°C", sourceNote: null };
  setup.markers.refresh();

  assert.deepEqual(windowRows(setup.host)[0], [
    ["Rainfall", "12 mm", ""],
    ["Temperature", "22 °C", ""],
  ]);
});

test("rows keep their count and a reserved note line while notes come and go", async (context) => {
  let note: string | null = null;
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }], readout: null });
  setup.views.push(
    fieldView(() => ({ title: "Rainfall", text: "12", unit: "mm", sourceNote: note }), SERIES_TIME),
    fieldView(() => null, SERIES_TIME),
  );
  setup.markers.refresh();
  const noteBox = () => setup.host.querySelector(".marker-note") as HTMLElement;
  const rowCount = () => windowRows(setup.host)[0].length;
  const before = rowCount();

  note = "Estimated from nearby cells";
  setup.markers.refresh();

  assert.equal(rowCount(), before);
  assert.equal(noteBox().textContent, note);

  note = null;
  setup.markers.refresh();

  assert.equal(rowCount(), before);
  assert.equal(noteBox().textContent, "");
});

test("the sheet gives rows fixed geometry that the hidden rule still overrides", () => {
  const sheet = readFileSync(new URL("./style.css", import.meta.url), "utf8");

  assert.match(sheet, /\.marker-window \.marker-row\[hidden\]\s*\{\s*display:\s*none/);
  assert.match(sheet, /\.marker-window \.marker-value\s*\{[^}]*tabular-nums/);
  assert.match(sheet, /\.marker-window \.marker-note\s*\{[^}]*\sheight:[^}]*line-height:/);
  assert.doesNotMatch(sheet, /marker-note:empty/);
});

test("a selected card stays selected through time refreshes and a Play press", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }], series: true });
  const win = setup.windows[0];
  const play = setup.window.document.createElement("button");
  setup.host.append(play);
  win.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  play.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));
  setup.markers.refresh();
  setup.markers.refresh();

  assert.equal(win.classList.contains("marker-selected"), true);
  assert.equal(setup.pins[0].element.classList.contains("marker-selected"), true);
});

test("a time refresh scrolls the dock to a selected docked card that is out of view", async (context) => {
  const setup = await selectedDockedSetup(context);
  setup.dock.scrollTop = 0;

  setup.markers.refresh();

  assert.equal(setup.dock.scrollTop, 400 + 120 + 8 - 300);

  setup.dock.scrollTop = 900;
  setup.markers.refresh();

  assert.equal(setup.dock.scrollTop, 400 - 8);
});

test("a time refresh leaves a docked card that is fully in view where it is", async (context) => {
  const setup = await selectedDockedSetup(context);
  setup.dock.scrollTop = 250;

  setup.markers.refresh();

  assert.equal(setup.dock.scrollTop, 250);
});

test("scrolling the dock by hand stops following for two seconds", async (context) => {
  const setup = await selectedDockedSetup(context);
  await new Promise<void>((resolve) => setup.window.requestAnimationFrame(() => resolve()));
  mock.timers.enable({ apis: ["Date"], now: 1000 });
  context.after(() => mock.timers.reset());

  setup.dock.scrollTop = 0;
  setup.dock.dispatchEvent(new setup.window.Event("scroll"));
  setup.markers.refresh();

  assert.equal(setup.dock.scrollTop, 0);

  mock.timers.tick(1999);
  setup.markers.refresh();

  assert.equal(setup.dock.scrollTop, 0);

  mock.timers.tick(1);
  setup.markers.refresh();

  assert.equal(setup.dock.scrollTop, 400 + 120 + 8 - 300);
});

test("the dock's own follow scroll does not pause following", async (context) => {
  const setup = await selectedDockedSetup(context);
  setup.dock.scrollTop = 0;
  setup.markers.refresh();

  setup.dock.dispatchEvent(new setup.window.Event("scroll"));
  setup.dock.scrollTop = 0;
  setup.markers.refresh();

  assert.equal(setup.dock.scrollTop, 400 + 120 + 8 - 300);
});

test("a time refresh never scrolls the dock without a selection", async (context) => {
  const setup = await selectedDockedSetup(context);
  setup.windows[0].dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));
  setup.map.emit("click", { lngLat: { lat: 0, lng: 0 }, originalEvent: { target: null } });
  setup.dock.scrollTop = 0;

  setup.markers.refresh();

  assert.equal(setup.dock.scrollTop, 0);
});

test("a time refresh never scrolls the dock during a drag", async (context) => {
  const setup = await selectedDockedSetup(context);
  dragStart(setup, setup.windows[0], 100, 100);
  setup.dock.scrollTop = 0;

  setup.markers.refresh();

  assert.equal(setup.dock.scrollTop, 0);
});

test("a selected floating card keeps its position and stays on top through a refresh", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "A" },
      { lat: 1, lng: 38, label: "B" },
    ],
  });
  const [first] = setup.windows;
  first.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));
  first.style.zIndex = "1";
  const { left, top } = first.style;

  setup.markers.refresh();

  assert.equal(first.style.left, left);
  assert.equal(first.style.top, top);
  assert.ok(Number(first.style.zIndex) > 1);
});

test("a layer that reads nothing at first already has its row, which fills in later", async (context) => {
  let late: LayerReading | null = null;
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }], readout: null });
  setup.views.push(
    fieldView(() => ({ title: "Rainfall", text: "12", unit: "mm", sourceNote: null }), SERIES_TIME),
    fieldView(() => late, SERIES_TIME),
  );
  setup.markers.refresh();

  assert.equal(windowRows(setup.host)[0].length, 2);

  late = { title: "Wind", text: "3", unit: "m/s", sourceNote: null };
  setup.markers.refresh();

  assert.deepEqual(windowRows(setup.host)[0][1], ["Wind", "3 m/s", ""]);
});

test("a blend lists a row per input even while one input has no reading", async (context) => {
  let readings = [reading("Rainfall", "12")];
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }], readout: null });
  setup.views.push(blendView(() => readings));
  setup.markers.refresh();

  assert.equal(windowRows(setup.host)[0].length, 2);

  readings = [reading("Rainfall", "12"), reading("Temperature", "9")];
  setup.markers.refresh();

  assert.deepEqual(
    windowRows(setup.host)[0].map((row) => row[0]),
    ["Rainfall", "Temperature"],
  );

  readings = [reading("Temperature", "9")];
  setup.markers.refresh();

  assert.deepEqual(windowRows(setup.host)[0], [
    ["Rainfall", "12 mm", ""],
    ["Temperature", "9 mm", ""],
  ]);
});

test("an explicit Loading reading keeps the held value until the data arrives", async (context) => {
  let text = "12";
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }], readout: null });
  setup.views.push(fieldView(() => reading("Rainfall", text), SERIES_TIME));
  setup.markers.refresh();

  text = "Loading";
  setup.markers.refresh();

  assert.deepEqual(windowRows(setup.host)[0], [["Rainfall", "12 mm", ""]]);

  text = "13";
  setup.markers.refresh();

  assert.deepEqual(windowRows(setup.host)[0], [["Rainfall", "13 mm", ""]]);
});

test("a slot that never had a value shows Loading for a Loading reading", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }], readout: null });
  setup.views.push(fieldView(() => reading("Rainfall", "Loading"), SERIES_TIME));
  setup.markers.refresh();

  assert.deepEqual(windowRows(setup.host)[0], [["Rainfall", "Loading mm", ""]]);
});

test("marker cards ask layers to report missing time steps", async (context) => {
  const received: (boolean | undefined)[] = [];
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }], readout: null });
  setup.views.push(
    fieldView((_lng, _lat, options) => {
      received.push(options?.reportMissing);
      return reading("Rainfall", "12");
    }, SERIES_TIME),
  );
  setup.markers.refresh();

  assert.equal(received.at(-1), true);
});

test("two blend inputs with the same title keep separate rows", async (context) => {
  let readings = [reading("Same", "10"), reading("Same", "20")];
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }], readout: null });
  setup.views.push(blendView(() => readings));
  setup.markers.refresh();

  assert.deepEqual(windowRows(setup.host)[0], [
    ["Same", "10 mm", ""],
    ["Same", "20 mm", ""],
  ]);

  readings = [reading("Same", "20")];
  setup.markers.refresh();

  assert.equal(windowRows(setup.host)[0].length, 2);
});

test("a note arriving on a row that never had one keeps the row's note line in place", async (context) => {
  let note: string | null = null;
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }], readout: null });
  setup.views.push(
    fieldView(() => ({ title: "Rainfall", text: "12", unit: "mm", sourceNote: note }), SERIES_TIME),
  );
  setup.markers.refresh();
  const noteBox = setup.host.querySelector(".marker-note") as HTMLElement;

  assert.equal(noteBox.hidden, false);
  assert.equal(noteBox.textContent, "");

  note = "Estimated";
  setup.markers.refresh();

  assert.equal(noteBox.textContent, "Estimated");
});

test("a finished user resize ends the watch so content growth never clamps", async (context) => {
  const ro = installResizeObserver(context);
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  setup.window.innerWidth = 700;
  dragWindow(setup, win, 500, 0);
  stubRect(win, 408, 84, 200);
  pressAt(setup, win, 670, 280);
  setup.window.document.dispatchEvent(new setup.window.MouseEvent("mouseup", { bubbles: true }));

  stubSize(win, 500, 200);
  ro.fire(win);

  assert.equal(win.style.left, "408px");
});

test("a window blur ends a user resize watch", async (context) => {
  const ro = installResizeObserver(context);
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  setup.window.innerWidth = 700;
  dragWindow(setup, win, 500, 0);
  stubRect(win, 408, 84, 200);
  pressAt(setup, win, 670, 280);
  setup.window.dispatchEvent(new setup.window.Event("blur"));

  stubSize(win, 500, 200);
  ro.fire(win);

  assert.equal(win.style.left, "408px");
});

test("destroying a card mid resize removes the document listeners", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  stubRect(win, 408, 84, 200);
  const documentHandlers = trackDocumentHandlers(setup);
  pressAt(setup, win, 670, 280);

  setup.markers.destroy();

  for (const type of ["pointerup", "pointercancel", "mouseup"]) {
    assert.equal(documentHandlers.removed.includes(type), true, type);
  }
});

test("a selected card flush with the dock edge causes no scroll write across refreshes", async (context) => {
  const setup = await selectedDockedSetup(context);
  const writes: number[] = [];
  let scrollTop = 220;
  Object.defineProperty(setup.dock, "scrollTop", {
    get: () => scrollTop,
    set: (next: number) => {
      writes.push(next);
      scrollTop = next;
    },
    configurable: true,
  });

  for (let refresh = 0; refresh < 3; refresh++) setup.markers.refresh();

  assert.deepEqual(writes, []);
});

test("a selected card taller than the dock that spans it is left alone", async (context) => {
  const setup = await selectedDockedSetup(context);
  Object.defineProperty(setup.windows[2], "offsetHeight", { value: 500, configurable: true });
  setup.dock.scrollTop = 450;

  setup.markers.refresh();

  assert.equal(setup.dock.scrollTop, 450);
});

test("the reveal never scrolls past the end of the dock content", async (context) => {
  const setup = await selectedDockedSetup(context);
  Object.defineProperty(setup.dock, "scrollHeight", { value: 520, configurable: true });
  setup.dock.scrollTop = 0;

  setup.markers.refresh();

  assert.equal(setup.dock.scrollTop, 220);
});

test("selecting a card below or above the dock view reveals it with its margin", async (context) => {
  const setup = await selectedDockedSetup(context);
  const [first, , third] = setup.windows;
  Object.defineProperty(first, "offsetTop", { value: 0, configurable: true });
  Object.defineProperty(first, "offsetHeight", { value: 120, configurable: true });

  third.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));
  setup.dock.scrollTop = 0;
  first.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));
  third.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(setup.dock.scrollTop, 400 + 120 + 8 - 300);

  first.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(setup.dock.scrollTop, 0);
});

test("a docked card taller than the dock view is aligned at its top", async (context) => {
  const setup = await selectedDockedSetup(context);
  Object.defineProperty(setup.windows[2], "offsetHeight", { value: 500, configurable: true });
  setup.dock.scrollTop = 0;

  setup.windows[2].dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  assert.equal(setup.dock.scrollTop, 400 - 8);
});

test("a selection reveal measures again after the next frame", async (context) => {
  const setup = await selectedDockedSetup(context);
  setup.dock.scrollTop = 0;
  setup.windows[2].dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));
  Object.defineProperty(setup.windows[2], "offsetHeight", { value: 200, configurable: true });
  await new Promise<void>((resolve) => setup.window.requestAnimationFrame(() => resolve()));

  assert.equal(setup.dock.scrollTop, 400 + 200 + 8 - 300);
});

test("a user scroll before the queued selection reveal stops it scrolling back", async (context) => {
  const setup = await selectedDockedSetup(context);
  await new Promise<void>((resolve) => setup.window.requestAnimationFrame(() => resolve()));
  setup.dock.scrollTop = 300;
  setup.windows[2].dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));
  setup.dock.scrollTop = 0;
  setup.dock.dispatchEvent(new setup.window.Event("scroll"));
  await new Promise<void>((resolve) => setup.window.requestAnimationFrame(() => resolve()));

  assert.equal(setup.dock.scrollTop, 0);
});

test("undocking a selected card before the queued reveal leaves the dock where it is", async (context) => {
  const setup = await selectedDockedSetup(context);
  setup.dock.scrollTop = 0;
  setup.windows[2].dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));
  setup.dock.scrollTop = 50;
  const undockButton = [...setup.windows[2].querySelectorAll("button")].find(
    (button) => button.textContent === "Undock",
  )!;
  undockButton.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));
  await new Promise<void>((resolve) => setup.window.requestAnimationFrame(() => resolve()));

  assert.equal(setup.dock.scrollTop, 50);
});

test("Show all layers lists a hidden view as loading beside the shown one", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }], readout: null });
  setup.views.push(
    fieldView(() => ({ title: "Rainfall", text: "12", unit: "mm", sourceNote: null })),
    fieldView(() => null),
  );
  setup.markers.refresh();

  assert.deepEqual(windowRows(setup.host)[0], [
    ["Rainfall", "12 mm", ""],
    ["View", "Loading", ""],
  ]);

  setup.tools.setShowAllLayers(true);
  setup.markers.refresh();

  assert.deepEqual(windowRows(setup.host)[0], [
    ["Rainfall", "12 mm", ""],
    ["View", "Loading", ""],
  ]);
});

const SERIES_TIME: TimeDoc = {
  step: "P1M",
  values: ["2026-09-01"],
  end: "2026-10-01",
  method: "mean",
};

function markerSetup(
  context: { after(hook: () => void | Promise<void>): void },
  {
    markers = [],
    shift = 0,
    readout = defaultReadout,
    series = false,
    bbox = BBOX,
  }: {
    markers?: { letter?: string; lat: number; lng: number; label: string }[];
    shift?: number;
    readout?: LayerView["readout"] | null;
    series?: boolean;
    bbox?: Bbox;
  } = {},
) {
  const window = new Window({ url: "http://localhost/" });
  context.after(() => void window.happyDOM.abort());

  const host = window.document.body;
  const bar = window.document.createElement("div");
  host.append(bar);
  const dock = window.document.createElement("div");
  dock.className = "marker-dock";
  dock.hidden = true;
  host.append(dock);

  const tools = mountSceneTools(bar);
  const store = createSceneStore([], {
    layers: {},
    off: new Set(),
    showAs: {},
    outline: { ...DEFAULT_OUTLINE },
    markers: markers.map((marker, index) => ({ letter: markerLetter(index)!, ...marker })),
  });

  let step = "2026-09";
  const views: LayerView[] = [];
  if (readout !== null && readout !== undefined) {
    views.push(fieldView(readout, series ? SERIES_TIME : null));
  }
  const map = fakeMap();
  const pins = fakePins();
  const mounted = mountSceneMarkers({
    map: map as never,
    tools,
    store,
    views: () => views,
    stepLabel: () => step,
    bbox,
    shift,
    column: null,
    timeBar: null,
    host,
    dock,
    createPin: pins.create,
  });

  return {
    window,
    host,
    dock,
    tools,
    store,
    views,
    map,
    pins: pins.list,
    markers: mounted,
    get step() {
      return step;
    },
    set step(next: string) {
      step = next;
    },
    get windows() {
      return [...host.querySelectorAll(".marker-window")] as HTMLElement[];
    },
  };
}

// Three docked cards with the last selected, so the dock scrolls to reach it.
async function selectedDockedSetup(context: { after(hook: () => void | Promise<void>): void }) {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "A" },
      { lat: 1, lng: 38, label: "B" },
      { lat: 2, lng: 39, label: "C" },
    ],
    series: true,
  });
  for (const win of setup.windows) dockByButton(setup, win);

  const target = setup.windows[2];
  Object.defineProperty(target, "offsetTop", { value: 400, configurable: true });
  Object.defineProperty(target, "offsetHeight", { value: 120, configurable: true });
  Object.defineProperty(setup.dock, "clientHeight", { value: 300, configurable: true });
  Object.defineProperty(setup.dock, "scrollHeight", { value: 700, configurable: true });
  await new Promise<void>((resolve) => setup.window.requestAnimationFrame(() => resolve()));

  return setup;
}

function reading(title: string, text: string): LayerReading {
  return { title, text, unit: "mm", sourceNote: null };
}

// A blend double that lists one reading per input, like the real blend's readouts.
function blendView(readouts: () => LayerReading[]): LayerView {
  return {
    ...fieldView(() => null, SERIES_TIME),
    inputIds: ["rain", "temperature"],
    readouts,
  } as LayerView;
}

function defaultReadout(): LayerReading {
  return { title: "Rainfall", text: "12", unit: "mm", sourceNote: null };
}

function fieldView(
  readout: NonNullable<LayerView["readout"]>,
  time: LayerView["time"] = null,
): LayerView {
  return {
    parts: [{ id: "view", label: "View", layerIds: [] }],
    options: [],
    time,
    setTime: () => {},
    readout,
    legend: () => null,
    destroy: () => {},
  };
}

function clickName(setup: { window: Window }, name: HTMLElement) {
  name.dispatchEvent(
    new setup.window.PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      clientX: 50,
      clientY: 50,
      pointerId: 1,
    }),
  );
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );
}

function pressAt(setup: { window: Window }, target: HTMLElement, clientX: number, clientY: number) {
  target.dispatchEvent(
    new setup.window.PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      clientX,
      clientY,
      pointerId: 1,
    }),
  );
}

function dragStart(setup: { window: Window }, win: HTMLElement, clientX: number, clientY: number) {
  const head = win.querySelector(".marker-head") as HTMLElement;
  head.dispatchEvent(
    new setup.window.PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      clientX,
      clientY,
      pointerId: 1,
    }),
  );
}

async function dragTo(setup: { window: Window }, clientX: number, clientY: number) {
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointermove", { bubbles: true, clientX, clientY, pointerId: 1 }),
  );

  // One frame applies the move and the next starts the slide, so three cover both.
  for (let frame = 0; frame < 3; frame++) {
    await new Promise<void>((resolve) => setup.window.requestAnimationFrame(() => resolve()));
  }
}

function buttonNamed(win: HTMLElement, name: string) {
  return [...win.querySelectorAll("button")].find((button) => button.textContent === name)!;
}

function dockByButton(setup: { window: Window }, win: HTMLElement) {
  buttonNamed(win, "Dock").dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));
}

// Counts the layout reads a drag makes on one card, since happy-dom has no layout.
function stubRect(win: HTMLElement, left: number, top: number, height: number) {
  const reads = { count: 0 };
  Object.defineProperty(win, "getBoundingClientRect", {
    value: () => {
      reads.count += 1;

      return { left, top, right: left + 264, bottom: top + height, width: 264, height };
    },
    configurable: true,
  });

  return reads;
}

function dragWindow(setup: { window: Window }, win: HTMLElement, clientX: number, clientY: number) {
  dragStart(setup, win, 100, 100);
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointermove", { bubbles: true, clientX, clientY, pointerId: 1 }),
  );
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );
}

function stubSize(win: HTMLElement, width: number, height: number) {
  Object.defineProperty(win, "offsetWidth", { value: width, configurable: true });
  Object.defineProperty(win, "offsetHeight", { value: height, configurable: true });
}

interface ResizeObserverDouble {
  target: Element | null;
  disconnected: boolean;
  callback: () => void;
}

function installResizeObserver(context: { after(hook: () => void | Promise<void>): void }) {
  const previous = (globalThis as Record<string, unknown>).ResizeObserver;
  context.after(() => {
    if (previous === undefined) Reflect.deleteProperty(globalThis, "ResizeObserver");
    else (globalThis as Record<string, unknown>).ResizeObserver = previous;
  });
  const instances: ResizeObserverDouble[] = [];
  (globalThis as Record<string, unknown>).ResizeObserver = class {
    target: Element | null = null;
    disconnected = false;
    constructor(readonly callback: () => void) {
      instances.push(this);
    }
    observe(target: Element) {
      this.target = target;
    }
    unobserve() {}
    disconnect() {
      this.disconnected = true;
    }
  };
  return {
    count: () => instances.length,
    allDisconnected: () => instances.length > 0 && instances.every((item) => item.disconnected),
    fire(win: Element) {
      for (const item of instances) {
        if (item.target === win) item.callback();
      }
    },
  };
}

function trackDocumentHandlers(setup: { window: Window }) {
  const doc = setup.window.document as unknown as {
    addEventListener(type: string, listener: (event: Event) => void): void;
    removeEventListener(type: string, listener: (event: Event) => void): void;
  };
  const added: string[] = [];
  const removed: string[] = [];
  const originalAdd = doc.addEventListener.bind(doc);
  const originalRemove = doc.removeEventListener.bind(doc);
  doc.addEventListener = (type: string, listener: (event: Event) => void) => {
    added.push(type);
    originalAdd(type, listener);
  };
  doc.removeEventListener = (type: string, listener: (event: Event) => void) => {
    removed.push(type);
    originalRemove(type, listener);
  };
  return { added, removed };
}

function fakeMap() {
  const listeners = new Map<string, Set<(event: never) => void>>();

  return {
    on(type: string, listener: (event: never) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    off(type: string, listener: (event: never) => void) {
      listeners.get(type)?.delete(listener);
    },
    emit(type: string, event: unknown) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event as never);
    },
  };
}

function fakePins() {
  const list: FakePin[] = [];

  return {
    list,
    create: (element: HTMLElement, lng: number, lat: number) => {
      const pin = new FakePin(element, lng, lat);
      list.push(pin);
      return pin as unknown as MarkerPin;
    },
  };
}

class FakePin {
  removed = false;
  draggable = false;
  private readonly dragEnd: (() => void)[] = [];

  constructor(
    readonly element: HTMLElement,
    public lng: number,
    public lat: number,
  ) {}

  setLngLat([lng, lat]: [number, number]) {
    this.lng = lng;
    this.lat = lat;
  }

  getLngLat() {
    return { lng: this.lng, lat: this.lat };
  }

  setDraggable(draggable: boolean) {
    this.draggable = draggable;
  }

  remove() {
    this.removed = true;
  }

  getElement() {
    return this.element;
  }

  onDragEnd(listener: () => void) {
    this.dragEnd.push(listener);
  }

  moveTo(lng: number, lat: number) {
    this.lng = lng;
    this.lat = lat;
  }

  fireDragEnd() {
    for (const listener of [...this.dragEnd]) listener();
  }
}

function fullMarkers() {
  return Array.from({ length: MAX_MARKERS }, (_, index) => ({
    lat: index,
    lng: 33 + index,
    label: "",
  }));
}

function storeMarkers(setup: { store: SceneStore }) {
  return setup.store.getSnapshot().display.markers ?? [];
}

function linkOf(setup: { store: SceneStore }) {
  return formatDisplayParams(setup.store.getSnapshot().display, []);
}

function markerButton(setup: { host: HTMLElement }) {
  return [...setup.host.querySelectorAll("button")].find(
    (button) => button.textContent === "Marker" || button.title.includes("markers"),
  )!;
}

function windowNames(host: HTMLElement) {
  return [...host.querySelectorAll(".marker-name")].map((name) => name.textContent);
}

function windowCoords(host: HTMLElement) {
  return [...host.querySelectorAll(".marker-coords")].map((coords) => coords.textContent);
}

function windowRows(host: HTMLElement) {
  return [...host.querySelectorAll(".marker-window")].map((win) =>
    [...win.querySelectorAll(".marker-row")]
      .filter((row) => !(row as HTMLElement).hidden)
      .map((row) => [...row.querySelectorAll("span")].map((cell) => cell.textContent)),
  );
}

function stepText(host: HTMLElement) {
  return host.querySelector(".marker-step")?.textContent;
}

function emptyText(host: HTMLElement) {
  const empty = host.querySelector<HTMLElement>(".marker-empty");
  if (!empty) return undefined;
  return empty.hidden ? null : empty.textContent;
}

function deleteFirst(setup: { window: Window; windows: HTMLElement[] }) {
  const win = setup.windows[0];
  const remove = [...win.querySelectorAll("button")].find(
    (button) => button.textContent === "Delete",
  )!;
  remove.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));
}

function cssOf(color: string) {
  const probe = new Window({ url: "http://localhost/" }).document.createElement("div");
  probe.style.backgroundColor = color;
  const css = probe.style.backgroundColor;
  probe.ownerDocument.defaultView.happyDOM.abort();
  return css;
}
