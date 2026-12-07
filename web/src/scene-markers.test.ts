import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";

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
  assert.deepEqual(windowNames(setup.host), ["base", "B"]);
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

  assert.deepEqual(storeMarkers(setup), [{ lat: 0, lng: 37, label: "" }]);
  assert.ok(linkOf(setup).includes("&markers=0:37"));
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

  assert.deepEqual(storeMarkers(setup), [{ lat: 1, lng: 38, label: "" }]);
  assert.ok(linkOf(setup).includes("&markers=1:38"));

  setup.tools.setTool("pointer");

  assert.equal(setup.pins[0].draggable, false);
});

test("a drag ending outside the bbox snaps the pin back with no link change", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const before = linkOf(setup);
  setup.tools.setTool("marker");

  setup.pins[0].moveTo(50, 1);
  setup.pins[0].fireDragEnd();

  assert.deepEqual(storeMarkers(setup), [{ lat: 0, lng: 37, label: "" }]);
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

  assert.deepEqual(storeMarkers(setup), [{ lat: 0, lng: 180.1, label: "" }]);
  assert.ok(Math.abs(setup.pins[0].lng - -179.9) < 1e-9);

  setup.pins[0].moveTo(-179.5, 1);
  setup.pins[0].fireDragEnd();

  assert.deepEqual(storeMarkers(setup), [{ lat: 1, lng: 180.5, label: "" }]);

  const token = new URLSearchParams(linkOf(setup)).get("markers") ?? "";
  assert.deepEqual(parseMarkers(token, bbox), {
    markers: [{ lat: 1, lng: 180.5, label: "" }],
    dropped: false,
  });
});

test("delete removes the marker and reassigns the letters", async (context) => {
  const setup = markerSetup(context, {
    markers: [
      { lat: 0, lng: 37, label: "" },
      { lat: 1, lng: 38, label: "" },
    ],
  });

  deleteFirst(setup);

  assert.deepEqual(storeMarkers(setup), [{ lat: 1, lng: 38, label: "" }]);
  assert.ok(linkOf(setup).includes("&markers=1:38"));
  assert.deepEqual(windowNames(setup.host), ["A"]);
  assert.equal(setup.pins[0].removed, true);
  assert.equal(setup.pins[1].removed, false);
  assert.equal(setup.pins[1].element.textContent, "A");
});

test("the Delete key removes the focused marker", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];

  win.dispatchEvent(new setup.window.KeyboardEvent("keydown", { key: "Delete", bubbles: true }));

  assert.equal(storeMarkers(setup).length, 0);
});

test("double-clicking the title renames the marker and the link", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const name = setup.host.querySelector(".marker-name") as HTMLElement;
  name.dispatchEvent(new setup.window.MouseEvent("dblclick", { bubbles: true }));

  const input = setup.host.querySelector<HTMLInputElement>(".marker-rename")!;
  assert.equal(input.value, "A");

  input.value = "home base";
  input.dispatchEvent(new setup.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

  assert.deepEqual(storeMarkers(setup), [{ lat: 0, lng: 37, label: "home base" }]);
  assert.ok(linkOf(setup).includes("&markers=0:37:home%20base"));
  assert.deepEqual(windowNames(setup.host), ["home base"]);
});

test("a long rename keeps 32 characters without splitting the emoji", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const name = setup.host.querySelector(".marker-name") as HTMLElement;
  name.dispatchEvent(new setup.window.MouseEvent("dblclick", { bubbles: true }));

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

test("a resized window re-clamps into the free map area", async (context) => {
  const ro = installResizeObserver(context);
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  setup.window.innerWidth = 700;

  dragWindow(setup, win, 500, 0);

  assert.equal(win.style.left, "408px");

  stubSize(win, 500, 200);
  ro.fire(win);

  assert.equal(win.style.left, "192px");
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

test("Escape cancels a drag back to its start without a line or highlight", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  dragStart(setup, win, 100, 100);
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointermove", {
      bubbles: true,
      clientX: 500,
      clientY: 200,
      pointerId: 1,
    }),
  );

  assert.equal(win.style.left, "408px");

  setup.window.document.dispatchEvent(
    new setup.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }),
  );

  assert.equal(win.style.left, "8px");
  assert.equal(win.style.top, "84px");
  assert.equal(setup.dock.querySelector(".marker-drop-line"), null);
  assert.equal(setup.dock.classList.contains("marker-dock-active"), false);
});

test("pointer cancellation and window blur cancel a drag", async (context) => {
  for (const end of ["pointercancel", "blur"] as const) {
    const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
    const win = setup.windows[0];
    dragStart(setup, win, 100, 100);
    setup.window.document.dispatchEvent(
      new setup.window.PointerEvent("pointermove", {
        bubbles: true,
        clientX: 500,
        clientY: 200,
        pointerId: 1,
      }),
    );

    assert.equal(win.style.left, "408px");

    if (end === "blur") setup.window.dispatchEvent(new setup.window.Event("blur"));
    else {
      setup.window.document.dispatchEvent(
        new setup.window.PointerEvent("pointercancel", { bubbles: true, pointerId: 1 }),
      );
    }

    assert.equal(win.style.left, "8px");
    assert.equal(setup.dock.querySelector(".marker-drop-line"), null);
    assert.equal(setup.dock.classList.contains("marker-dock-active"), false);
  }
});

test("deleting a dragged card over an empty dock clears the line and hides the dock", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  dragStart(setup, win, 500, 200);
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointermove", {
      bubbles: true,
      clientX: 100,
      clientY: 200,
      pointerId: 1,
    }),
  );

  assert.ok(setup.dock.querySelector(".marker-drop-line"));

  deleteFirst(setup);

  assert.equal(setup.dock.querySelector(".marker-drop-line"), null);
  assert.equal(setup.dock.classList.contains("marker-dock-active"), false);
  assert.equal(setup.dock.hidden, true);
});

test("a second move after leaving the dock continues without jumping back", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }] });
  const win = setup.windows[0];
  const dockButton = [...win.querySelectorAll("button")].find(
    (button) => button.textContent === "Dock",
  )!;
  dockButton.dispatchEvent(new setup.window.MouseEvent("click", { bubbles: true }));

  const head = win.querySelector(".marker-head") as HTMLElement;
  head.dispatchEvent(
    new setup.window.PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      clientX: 100,
      clientY: 300,
      pointerId: 1,
    }),
  );
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointermove", {
      bubbles: true,
      clientX: 500,
      clientY: 200,
      pointerId: 1,
    }),
  );

  assert.equal(win.style.left, "480px");
  assert.equal(win.style.top, "190px");

  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointermove", {
      bubbles: true,
      clientX: 520,
      clientY: 220,
      pointerId: 1,
    }),
  );

  assert.equal(win.style.left, "500px");
  assert.equal(win.style.top, "210px");

  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );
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

  assert.deepEqual(
    [...setup.dock.children].filter(
      (child) => child !== setup.dock.querySelector(".marker-drop-line"),
    ),
    [second, first],
  );

  Object.defineProperty(second, "getBoundingClientRect", {
    value: () => ({ top: 0, bottom: 40, height: 40, left: 0, right: 264, width: 264 }),
    configurable: true,
  });
  Object.defineProperty(first, "getBoundingClientRect", {
    value: () => ({ top: 48, bottom: 88, height: 40, left: 0, right: 264, width: 264 }),
    configurable: true,
  });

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
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointermove", {
      bubbles: true,
      clientX: 100,
      clientY: 60,
      pointerId: 1,
    }),
  );

  assert.equal(setup.dock.children[1], setup.dock.querySelector(".marker-drop-line"));

  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );

  assert.deepEqual(
    [...setup.dock.children].filter((child) => child.classList.contains("marker-window")),
    [second, third, first],
  );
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

  assert.deepEqual(storeMarkers(setup), [{ lat: 1, lng: 38, label: "" }]);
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

  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointermove", {
      bubbles: true,
      clientX: 100,
      clientY: 200,
      pointerId: 1,
    }),
  );

  assert.ok(setup.dock.querySelector(".marker-drop-line"));

  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );

  assert.equal(win.parentElement, setup.dock);
  assert.equal(setup.dock.querySelector(".marker-drop-line"), null);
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

test("dragging a floating card over the dock docks it at the line", async (context) => {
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
  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointermove", {
      bubbles: true,
      clientX: 100,
      clientY: 500,
      pointerId: 1,
    }),
  );

  assert.ok(setup.dock.querySelector(".marker-drop-line"));

  setup.window.document.dispatchEvent(
    new setup.window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }),
  );

  assert.equal(second.parentElement, setup.dock);
  assert.equal(setup.dock.querySelector(".marker-drop-line"), null);
});

test("a shrinking result hides its retained row from layout and recovers", async (context) => {
  let temperature: LayerReading | null = {
    title: "Temperature",
    text: "21",
    unit: "°C",
    sourceNote: null,
  };
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }], readout: null });
  setup.views.push(
    fieldView(() => ({ title: "Rainfall", text: "12", unit: "mm", sourceNote: null }), SERIES_TIME),
    fieldView(() => temperature, SERIES_TIME),
  );
  setup.markers.refresh();

  assert.deepEqual(windowRows(setup.host)[0], [
    ["Rainfall", "12 mm", ""],
    ["Temperature", "21 °C", ""],
  ]);

  temperature = null;
  setup.markers.refresh();

  assert.deepEqual(windowRows(setup.host)[0], [["Rainfall", "12 mm", ""]]);
  const rows = [...setup.host.querySelectorAll(".marker-row")];
  assert.equal(rows.length, 2);
  assert.equal((rows[0] as HTMLElement).hidden, false);
  assert.equal((rows[1] as HTMLElement).hidden, true);

  // The flex rule would otherwise keep the hidden row visible, so the sheet names it.
  const sheet = readFileSync(new URL("./style.css", import.meta.url), "utf8");
  assert.ok(sheet.includes(".marker-window .marker-row[hidden]"));
  assert.match(sheet, /\.marker-window \.marker-row\[hidden\]\s*\{\s*display:\s*none/);

  temperature = { title: "Temperature", text: "22", unit: "°C", sourceNote: null };
  setup.markers.refresh();

  assert.deepEqual(windowRows(setup.host)[0], [
    ["Rainfall", "12 mm", ""],
    ["Temperature", "22 °C", ""],
  ]);
});

test("Show all layers lists a hidden view as loading beside the shown one", async (context) => {
  const setup = markerSetup(context, { markers: [{ lat: 0, lng: 37, label: "" }], readout: null });
  setup.views.push(
    fieldView(() => ({ title: "Rainfall", text: "12", unit: "mm", sourceNote: null })),
    fieldView(() => null),
  );
  setup.markers.refresh();

  assert.deepEqual(windowRows(setup.host)[0], [["Rainfall", "12 mm", ""]]);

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
    markers?: { lat: number; lng: number; label: string }[];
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
    markers: markers.map((marker) => ({ ...marker })),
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
