import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Window } from "happy-dom";

import { copyReadoutRows, mountInspectLens, type CopiedReading } from "./scene-readout.ts";
import { mountSceneTools } from "./scene-tools.ts";
import type { LayerReading, LayerView, ReadoutOptions } from "./types.ts";

test("mouse moves share one unproject and one read per view per frame", async (context) => {
  const setup = lensSetup(context);
  setup.tools.setTool("inspect");

  setup.canvas.dispatchEvent(mouseMove(setup.window, 100, 200));
  setup.canvas.dispatchEvent(mouseMove(setup.window, 104, 204));
  setup.canvas.dispatchEvent(mouseMove(setup.window, 108, 208));

  assert.equal(setup.map.unprojectCalls.length, 0);

  setup.flushFrames();

  assert.deepEqual(setup.map.unprojectCalls, [[108, 208]]);
  assert.equal(setup.calls.length, 1);
  assert.deepEqual(setup.calls[0]?.point, { lng: 108, lat: 208 });
});

test("rows show the title, value with unit, fallback note, coordinates and step", async (context) => {
  const setup = lensSetup(context, {
    readings: [
      { title: "Rainfall", text: "12", unit: "mm", sourceNote: "ERA5" },
      { title: "Temperature", text: "21", unit: "°C", sourceNote: null },
    ],
    stepLabel: "2026-09",
  });
  setup.tools.setTool("inspect");

  setup.canvas.dispatchEvent(mouseMove(setup.window, 100, 200));
  setup.flushFrames();

  assert.equal(setup.lens.element.hidden, false);
  assert.deepEqual(rowTexts(setup), [
    ["Rainfall", "12 mm", "ERA5"],
    ["Temperature", "21 °C", ""],
  ]);
  assert.equal(coordsText(setup), "200.0000, 100.0000");
  assert.equal(stepText(setup), "2026-09");
  assert.equal(stepHidden(setup), false);
});

test("a view with one reading per half lists every half", async (context) => {
  const setup = lensSetup(context, {
    readings: [],
    blend: [
      { title: "Rainfall", text: "12", unit: "mm", sourceNote: null },
      { title: "Temperature", text: "21", unit: "°C", sourceNote: null },
    ],
  });
  setup.tools.setTool("inspect");

  setup.canvas.dispatchEvent(mouseMove(setup.window, 100, 200));
  setup.flushFrames();

  assert.deepEqual(rowTexts(setup), [
    ["Rainfall", "12 mm", ""],
    ["Temperature", "21 °C", ""],
  ]);
});

test("no rows show Outside the area with coordinates but no step for a static scene", async (context) => {
  const setup = lensSetup(context, { readings: [], stepLabel: null });
  setup.tools.setTool("inspect");

  setup.canvas.dispatchEvent(mouseMove(setup.window, 100, 200));
  setup.flushFrames();

  assert.equal(setup.lens.element.hidden, false);
  assert.equal(emptyText(setup), "Outside the area");
  assert.equal(coordsText(setup), "200.0000, 100.0000");
  assert.equal(stepText(setup), "");
  assert.equal(stepHidden(setup), true);
});

test("an empty lens rechecks once and stops polling until the pointer moves", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const setup = lensSetup(context, { readings: [] });
  let reading: LayerReading | null = null;
  setup.views.length = 0;
  setup.views.push(fieldView((lng, lat) => viewCall(setup, lng, lat, reading)));
  setup.tools.setTool("inspect");

  setup.canvas.dispatchEvent(mouseMove(setup.window, 100, 200));
  setup.flushFrames();

  assert.equal(emptyText(setup), "Outside the area");
  assert.equal(setup.calls.length, 1);

  context.mock.timers.tick(200);
  setup.flushFrames();

  assert.equal(emptyText(setup), "Outside the area");
  assert.equal(setup.calls.length, 2);

  // The single recheck spent itself, so nothing polls while the data stays away.
  context.mock.timers.tick(1000);
  setup.flushFrames();

  assert.equal(setup.calls.length, 2);

  reading = { title: "Rainfall", text: "12", unit: "mm", sourceNote: null };
  setup.canvas.dispatchEvent(mouseMove(setup.window, 104, 204));
  setup.flushFrames();

  assert.deepEqual(rowTexts(setup), [["Rainfall", "12 mm", ""]]);
  assert.equal(setup.calls.length, 3);
});

test("the lens hides during moves and returns to the last position", async (context) => {
  const setup = lensSetup(context, {
    readings: [{ title: "Rainfall", text: "12", unit: "mm", sourceNote: null }],
  });
  setup.tools.setTool("inspect");

  setup.canvas.dispatchEvent(mouseMove(setup.window, 100, 200));
  setup.flushFrames();

  assert.equal(setup.lens.element.hidden, false);

  setup.map.emit("movestart");
  setup.flushFrames();

  assert.equal(setup.lens.element.hidden, true);

  setup.map.emit("moveend");
  setup.flushFrames();

  assert.equal(setup.lens.element.hidden, false);
  assert.deepEqual(setup.map.unprojectCalls.at(-1), [100, 200]);
});

test("the lens hides over interface and follows the tool", async (context) => {
  const setup = lensSetup(context, {
    readings: [{ title: "Rainfall", text: "12", unit: "mm", sourceNote: null }],
  });
  setup.tools.setTool("inspect");

  setup.canvas.dispatchEvent(mouseMove(setup.window, 100, 200));
  setup.flushFrames();

  assert.equal(setup.lens.element.hidden, false);

  setup.panel.dispatchEvent(mouseMove(setup.window, 10, 10));
  setup.flushFrames();

  assert.equal(setup.lens.element.hidden, true);

  setup.canvas.dispatchEvent(mouseMove(setup.window, 100, 200));
  setup.flushFrames();

  setup.tools.setTool("marker");

  assert.equal(setup.lens.element.hidden, true);

  setup.tools.setTool("inspect");
  setup.flushFrames();

  assert.equal(setup.lens.element.hidden, false);
});

test("the lens flips at the map edges", async (context) => {
  const setup = lensSetup(context, {
    readings: [{ title: "Rainfall", text: "12", unit: "mm", sourceNote: null }],
  });
  Object.defineProperty(setup.lens.element, "offsetWidth", { value: 200 });
  Object.defineProperty(setup.lens.element, "offsetHeight", { value: 100 });
  setup.window.innerWidth = 300;
  setup.window.innerHeight = 300;
  setup.tools.setTool("inspect");

  setup.canvas.dispatchEvent(mouseMove(setup.window, 250, 250));
  setup.flushFrames();

  assert.equal(setup.lens.element.style.left, "34px");
  assert.equal(setup.lens.element.style.top, "134px");

  setup.canvas.dispatchEvent(mouseMove(setup.window, 10, 10));
  setup.flushFrames();

  assert.equal(setup.lens.element.style.left, "26px");
  assert.equal(setup.lens.element.style.top, "26px");
});

test("a terrain row shows its Loading reading and follows its ready signal", async (context) => {
  const setup = lensSetup(context, { readings: [], stepLabel: null });
  let reading: LayerReading | null = {
    title: "Terrain",
    text: "Loading",
    unit: "",
    sourceNote: null,
  };
  const signalled: (() => void)[] = [];
  setup.views.length = 0;
  setup.views.push(
    fieldView((lng, lat, options) => {
      viewCall(setup, lng, lat, reading);
      if (options?.onReady) signalled.push(options.onReady);
      return reading;
    }),
  );
  setup.tools.setTool("inspect");

  setup.canvas.dispatchEvent(mouseMove(setup.window, 100, 200));
  setup.flushFrames();

  assert.deepEqual(rowTexts(setup), [["Terrain", "Loading", ""]]);
  assert.equal(signalled.length, 1);

  reading = { title: "Terrain", text: "1,234", unit: "m", sourceNote: null };
  signalled.splice(0).forEach((signal) => signal());
  setup.flushFrames();

  assert.deepEqual(rowTexts(setup), [["Terrain", "1,234 m", ""]]);
});

test("repeated reads reuse the lens rows while their values change", async (context) => {
  const setup = lensSetup(context, { readings: [] });
  let rain: LayerReading = { title: "Rainfall", text: "12", unit: "mm", sourceNote: null };
  let temperature: LayerReading = {
    title: "Temperature",
    text: "21",
    unit: "°C",
    sourceNote: null,
  };
  setup.views.length = 0;
  setup.views.push(fieldView(() => rain));
  setup.views.push(fieldView(() => temperature));
  setup.tools.setTool("inspect");

  setup.canvas.dispatchEvent(mouseMove(setup.window, 100, 200));
  setup.flushFrames();

  const first = [...setup.lens.element.querySelectorAll(".inspect-row")];
  assert.equal(first.length, 2);
  assert.deepEqual(rowTexts(setup), [
    ["Rainfall", "12 mm", ""],
    ["Temperature", "21 °C", ""],
  ]);

  rain = { ...rain, text: "13" };
  temperature = { ...temperature, text: "22" };
  setup.canvas.dispatchEvent(mouseMove(setup.window, 104, 204));
  setup.flushFrames();

  const again = [...setup.lens.element.querySelectorAll(".inspect-row")];
  assert.equal(again.length, first.length);
  for (const [index, row] of again.entries()) assert.equal(row, first[index]);
  assert.deepEqual(rowTexts(setup), [
    ["Rainfall", "13 mm", ""],
    ["Temperature", "22 °C", ""],
  ]);
});

test("copied rows survive the view reusing its reading and reuse their slots", async () => {
  const shared: LayerReading = { title: "Rainfall", text: "12", unit: "mm", sourceNote: null };
  const views = [fieldView(() => shared)];
  const records: CopiedReading[] = [];

  assert.equal(copyReadoutRows(views, 0, 0, undefined, records), 1);

  shared.text = "99";

  assert.equal(records[0].text, "12");

  assert.equal(copyReadoutRows(views, 0, 0, undefined, records), 1);

  assert.equal(records.length, 1);
  assert.equal(records[0].text, "99");
});

test("copied rows list every blend half and pass the readout options through", async () => {
  const seen: (ReadoutOptions | undefined)[] = [];
  const halves = [
    { title: "Rainfall", text: "12", unit: "mm", sourceNote: null },
    { title: "Temperature", text: "21", unit: "°C", sourceNote: "ERA5" },
  ];
  const blend = {
    ...fieldView(() => {
      throw new Error("a blend lists its halves instead");
    }),
    readouts: () => halves,
  } as unknown as LayerView;
  const recorded = fieldView((lng, lat, options) => {
    seen.push(options);
    return { title: "Field", text: `${lng},${lat}`, unit: "", sourceNote: null };
  });
  const records: CopiedReading[] = [];

  assert.equal(copyReadoutRows([blend, recorded], 37, 0, { detail: "finest" }, records), 3);
  assert.deepEqual(
    records.map((record) => [record.title, record.text, record.unit, record.sourceNote]),
    [
      ["Rainfall", "12", "mm", null],
      ["Temperature", "21", "°C", "ERA5"],
      ["Field", "37,0", "", null],
    ],
  );
  assert.deepEqual(seen, [{ detail: "finest" }]);

  halves[0].text = "99";

  assert.equal(records[0].text, "12");
});

test("destroy removes the lens and ends its reads", async (context) => {
  const setup = lensSetup(context, {
    readings: [{ title: "Rainfall", text: "12", unit: "mm", sourceNote: null }],
  });
  setup.tools.setTool("inspect");

  setup.canvas.dispatchEvent(mouseMove(setup.window, 100, 200));
  setup.flushFrames();

  assert.equal(setup.lens.element.isConnected, true);

  setup.lens.destroy();

  assert.equal(setup.lens.element.isConnected, false);

  setup.canvas.dispatchEvent(mouseMove(setup.window, 120, 220));
  setup.flushFrames();
  setup.tools.setTool("marker");
  setup.map.emit("moveend");
  setup.flushFrames();

  assert.equal(setup.calls.length, 1);
});

test("a shrinking result hides its retained row from layout and recovers", async (context) => {
  const setup = lensSetup(context, { readings: [] });
  let temperature: LayerReading | null = {
    title: "Temperature",
    text: "21",
    unit: "°C",
    sourceNote: null,
  };
  setup.views.length = 0;
  setup.views.push(
    fieldView(() => ({ title: "Rainfall", text: "12", unit: "mm", sourceNote: null })),
  );
  setup.views.push(fieldView(() => temperature));
  setup.tools.setTool("inspect");

  setup.canvas.dispatchEvent(mouseMove(setup.window, 100, 200));
  setup.flushFrames();

  assert.deepEqual(rowTexts(setup), [
    ["Rainfall", "12 mm", ""],
    ["Temperature", "21 °C", ""],
  ]);

  temperature = null;
  setup.canvas.dispatchEvent(mouseMove(setup.window, 104, 204));
  setup.flushFrames();

  assert.deepEqual(rowTexts(setup), [["Rainfall", "12 mm", ""]]);
  const rows = [...setup.lens.element.querySelectorAll(".inspect-row")];
  assert.equal(rows.length, 2);
  assert.equal((rows[0] as HTMLElement).hidden, false);
  assert.equal((rows[1] as HTMLElement).hidden, true);

  // The flex rule would otherwise keep the hidden row visible, so the sheet names it.
  const sheet = readFileSync(new URL("./style.css", import.meta.url), "utf8");
  assert.ok(sheet.includes(".inspect-lens .inspect-row[hidden]"));
  assert.match(sheet, /\.inspect-lens \.inspect-row\[hidden\]\s*\{\s*display:\s*none/);

  temperature = { title: "Temperature", text: "22", unit: "°C", sourceNote: null };
  setup.canvas.dispatchEvent(mouseMove(setup.window, 108, 208));
  setup.flushFrames();

  assert.deepEqual(rowTexts(setup), [
    ["Rainfall", "12 mm", ""],
    ["Temperature", "22 °C", ""],
  ]);
});

test("Show all layers lists a silent view as loading beside the shown one", async (context) => {
  const setup = lensSetup(context, {
    readings: [{ title: "Rainfall", text: "12", unit: "mm", sourceNote: null }],
  });
  setup.views.push(fieldView(() => null));
  setup.views[1].parts[0].label = "Hidden";
  setup.tools.setTool("inspect");

  setup.canvas.dispatchEvent(mouseMove(setup.window, 100, 200));
  setup.flushFrames();

  assert.deepEqual(rowTexts(setup), [["Rainfall", "12 mm", ""]]);

  setup.tools.setShowAllLayers(true);
  setup.canvas.dispatchEvent(mouseMove(setup.window, 104, 204));
  setup.flushFrames();

  assert.deepEqual(rowTexts(setup), [
    ["Rainfall", "12 mm", ""],
    ["Hidden", "Loading", ""],
  ]);
});

function lensSetup(
  context: { after(hook: () => void | Promise<void>): void },
  {
    readings = [{ title: "Rainfall", text: "12", unit: "mm", sourceNote: null }],
    blend = null,
    stepLabel = "2026-09",
  }: {
    readings?: (LayerReading | null)[] | null;
    blend?: LayerReading[] | null;
    stepLabel?: string | null;
  } = {},
) {
  const window = new Window({ url: "http://localhost/" });
  context.after(() => void window.happyDOM.abort());

  const previousFrame = (globalThis as Record<string, unknown>).requestAnimationFrame;
  const frames: (() => void)[] = [];
  (globalThis as Record<string, unknown>).requestAnimationFrame = (callback: () => void) => {
    frames.push(callback);
    return frames.length;
  };
  context.after(() => {
    (globalThis as Record<string, unknown>).requestAnimationFrame = previousFrame;
  });

  const container = window.document.createElement("div");
  const canvas = window.document.createElement("canvas");
  const panel = window.document.createElement("div");
  container.append(canvas);
  window.document.body.append(container, panel);

  const bar = window.document.createElement("div");
  window.document.body.append(bar);
  const tools = mountSceneTools(bar);

  const map = fakeMap(canvas, container);
  const calls: { point: { lng: number; lat: number } }[] = [];
  const views: LayerView[] = [];
  if (readings) {
    for (const reading of readings) {
      views.push(
        fieldView((lng, lat) => {
          calls.push({ point: { lng, lat } });
          return reading;
        }),
      );
    }
  }
  if (blend) {
    views.push({
      ...fieldView(() => {
        throw new Error("a blend lists its halves instead");
      }),
      readouts: (lng: number, lat: number) => {
        calls.push({ point: { lng, lat } });
        return blend.map((reading) => ({ ...reading }));
      },
    } as unknown as LayerView);
  }

  const lens = mountInspectLens(container, {
    map: map as never,
    tools,
    views: () => views,
    stepLabel: () => stepLabel,
  });

  return {
    window,
    lens,
    tools,
    map,
    views,
    calls,
    canvas,
    panel,
    flushFrames() {
      for (const frame of frames.splice(0)) frame();
    },
  };
}

function fakeMap(canvas: HTMLElement, container: HTMLElement) {
  const listeners = new Map<string, Set<() => void>>();

  return {
    unprojectCalls: [] as [number, number][],
    unproject(point: [number, number]) {
      this.unprojectCalls.push(point);
      return { lng: point[0], lat: point[1] };
    },
    getCanvas: () => canvas,
    getContainer: () => container,
    on(type: string, listener: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    off(type: string, listener: () => void) {
      listeners.get(type)?.delete(listener);
    },
    emit(type: string) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener();
    },
  };
}

function fieldView(
  readout: (lng: number, lat: number, options?: ReadoutOptions) => LayerReading | null,
): LayerView {
  return {
    parts: [{ id: "view", label: "View", layerIds: [] }],
    options: [],
    time: null,
    setTime: () => {},
    readout,
    legend: () => null,
    destroy: () => {},
  };
}

function viewCall(
  setup: { calls: { point: { lng: number; lat: number } }[] },
  lng: number,
  lat: number,
  reading: LayerReading | null,
): LayerReading | null {
  setup.calls.push({ point: { lng, lat } });
  return reading;
}

function mouseMove(window: Window, clientX: number, clientY: number) {
  return new window.MouseEvent("mousemove", { bubbles: true, clientX, clientY });
}

function rowTexts(setup: { lens: { element: HTMLElement } }) {
  return [...setup.lens.element.querySelectorAll(".inspect-row")]
    .filter((row) => !(row as HTMLElement).hidden)
    .map((row) => [...row.querySelectorAll("span")].map((cell) => cell.textContent));
}

function coordsText(setup: { lens: { element: HTMLElement } }) {
  return setup.lens.element.querySelector(".inspect-coords")?.textContent;
}

function stepText(setup: { lens: { element: HTMLElement } }) {
  return setup.lens.element.querySelector(".inspect-step")?.textContent;
}

function stepHidden(setup: { lens: { element: HTMLElement }; window: Window }) {
  const step = setup.lens.element.querySelector(".inspect-step");
  return step instanceof setup.window.HTMLElement ? step.hidden : undefined;
}

function emptyText(setup: { lens: { element: HTMLElement }; window: Window }) {
  const empty = setup.lens.element.querySelector(".inspect-empty");
  if (!(empty instanceof setup.window.HTMLElement)) return undefined;
  return empty.hidden ? null : empty.textContent;
}
