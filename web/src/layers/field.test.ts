import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

import type { LayerContext, LayerDoc, ReadoutOptions } from "../types.ts";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    const source = mockModule(specifier);
    if (source && context.parentURL?.includes("/src/")) {
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }

    if (context.parentURL?.includes("/src/") && specifier.startsWith(".")) {
      const extension = specifier.endsWith(".ts") ? "" : ".ts";
      return next(new URL(`${specifier}${extension}`, context.parentURL).href, context);
    }

    return next(specifier, context);
  },
});
const { createSeriesView } = await import("./field.ts").finally(() => hooks.deregister());
const { createSourceNoteReader } = await import("./field-reader.ts");

function mockModule(specifier: string) {
  switch (specifier) {
    case "../data":
      return `
        export const arrayDoc = () => ({ path: "value" });
        export const chunkSpans = () => [{ href: "chunk", index: 0, count: 1 }];
        export const decode = () => null;
        export const decodeInSlices = async (raw) => raw;
        export const isCancel = (error) => error?.name === "AbortError";
        export const yieldToBrowser = async () => {};
        export const readArray = async () => globalThis.sourceCodes ?? null;
        export const readSteps = async () => [];
        export const readMask = async () => {
          globalThis.maskCalls = (globalThis.maskCalls ?? 0) + 1;
          if (globalThis.fieldMaskError) throw globalThis.fieldMaskError;
          return globalThis.fieldMask;
        };
      `;
    case "../step-reader":
      return `
        export const createStepReader = () => ({
          prime: () => {},
          release: () => {},
          setPlaying: () => {},
          maxLookahead: () => 4,
          read: (step) => new Promise((resolve, reject) => {
            const isFailing = globalThis.failedSteps.has(step);
            globalThis.pendingReads.push(() => {
              if (isFailing) reject(new Error("read failed"));
              else resolve(globalThis.stepValues[step]);
            });
          }),
        });
      `;
    case "../html":
      return `
        export const makeHtmlElement = () => ({
          shown: null,
          replaceChildren(element) { this.shown = element; },
        });
      `;
    case "../legend":
      return `
        const element = () => ({ children: [], append(child) { this.children.push(child); } });
        export const createZoomWatch = () => ({ setActive() {} });
        export const createDotLegend = () => ({
          element: element(),
          repaint() {},
        });
        export const dotLegend = element;
        export const dotLegendKey = (...parts) => JSON.stringify(parts);
        export const gradientLegend = element;
        export const isothermLegend = element;
        export const hatchLegend = () => "hatch";
      `;
    case "../map":
      return `
        export const addImagePair = () => {};
        export const maxTextureSize = () => 64;
        export const removeLayerAndSource = () => {};
        export const setImage = () => {};
        export const warmHiddenRaster = async () => {
          (globalThis.warmedIds ??= []).push("warmed");
        };
        export const setPairOpacities = (map, ids, opacities) => {
          globalThis.capturedOpacities.push([...opacities]);
        };
      `;
    case "../gpu/field-marks-layer":
      return `
        export const createFieldMarksLayer = () => ({
          layer: {},
          setHalo() {},
          setDensity() {},
          setInk() {},
          setMask() {},
          setFade(from, to, mix) {
            globalThis.markFades.push({
              from: from && Array.from(from),
              to: to && Array.from(to),
              mix,
            });
            if (to && globalThis.markUploads !== false) globalThis.markUploaded.add(to);
          },
          isReady: (positions) => globalThis.markUploaded.has(positions),
          setDots(isOn) { globalThis.dotsCalls.push(isOn); },
          setHatch(hasHatch) { globalThis.hatchCalls.push(hasHatch); },
          renderedDensity: () => globalThis.renderedDensity ?? 1,
          warmUp: async () => {},
        });
      `;
    case "../gpu/tiled-layer":
      return "export const keepThroughContextLoss = () => () => {};";
    case "./isolines":
      return `
        export const createIsolineOverlay = () => {
          const held = [];
          const cached = new Set();
          const failed = new Set();
          const overlay = {
            layerIds: [],
            interval: 1,
            setVisible(visible) {
              globalThis.isolineVisible.push(visible);
              if (!visible) {
                held.length = 0;
                cached.clear();
                failed.clear();
              }
            },
            setPlaying(isPlaying) {
              globalThis.isolinePlaying.push(isPlaying);
            },
            setValues(values, step) {
              globalThis.isolineValues.push(step);
              if (step < 0) return;
              cached.add(step);
              if (!held.includes(step)) {
                held.push(step);
                if (held.length > 2) held.shift();
              } else {
                const index = held.indexOf(step);
                held.splice(index, 1);
                held.push(step);
              }
            },
            prepareStep(step, values) {
              globalThis.isolinePrepares.push(step);
              if (step < 0 || held.includes(step) || failed.has(step)) return;
              cached.add(step);
            },
            frame(from, to, mix) {
              const reduced = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches
                ?? globalThis.matchMedia?.()?.matches ?? false;
              if (reduced) mix = 0;
              if (from === to) return true;
              if (mix <= 0) {
                if (from < 0) {
                  if (to >= 0 && !held.includes(to) && cached.has(to)) {
                    held.push(to);
                    if (held.length > 2) held.shift();
                  }
                  globalThis.isolineFrames.push({ from, to, mix });
                  return true;
                }
                if (!overlay.isSettled(from)) return false;
                const index = held.indexOf(from);
                if (index >= 0) {
                  held.splice(index, 1);
                  held.push(from);
                }
                if (to >= 0 && !held.includes(to) && cached.has(to)) {
                  held.push(to);
                  if (held.length > 2) held.shift();
                }
                globalThis.isolineFrames.push({ from, to, mix });
                return true;
              }
              if (from < 0 && to >= 0 && !held.includes(to) && cached.has(to)) {
                held.push(to);
                if (held.length > 2) held.shift();
              }
              if (!overlay.isReady(from, to)) return false;
              globalThis.isolineFrames.push({ from, to, mix });
              if (mix >= 1 && held.includes(to)) {
                const index = held.indexOf(to);
                held.splice(index, 1);
                held.push(to);
              }
              return true;
            },
            isSettled(step) {
              if (step < 0 || failed.has(step)) return true;
              const loaded = globalThis.isolineLoaded ?? true;
              return held.includes(step) && loaded;
            },
            isReady(from, to) {
              return overlay.isSettled(from) && overlay.isSettled(to);
            },
            holds(step) { return held.includes(step); },
            hasFailed(step) { return failed.has(step); },
            select(step) {
              globalThis.isolineSelects.push(step);
              return held.includes(step);
            },
            markFailed(step) { failed.add(step); },
            setSmooth() {
              held.length = 0;
              cached.clear();
              globalThis.isolineResets.push("smooth");
            },
            setUnits() {
              held.length = 0;
              cached.clear();
              globalThis.isolineResets.push("units");
            },
            setInk() {},
            setRange() {
              held.length = 0;
              cached.clear();
              globalThis.isolineResets.push("range");
            },
            destroy() {},
          };
          globalThis.lastIsolineOverlay = overlay;
          return overlay;
        };
      `;
    default:
      return null;
  }
}

const TIMES = ["2026-08-01", "2026-09-01", "2026-10-01"];
const HAS_NO_DATA = [Number.NaN, 1, 2, 3];
const COMPLETE = [1, 2, 3, 4];

test("the no-data hatch switches to the step that shows more at the midpoint", async () => {
  const { view, hatch, flush } = mountField([COMPLETE, HAS_NO_DATA, COMPLETE]);
  await showFirstStep(view, flush);

  assert.equal(hatch(), false);

  view.setFrame!(TIMES[0], TIMES[1], 0.25);

  assert.equal(hatch(), false);

  view.setFrame!(TIMES[0], TIMES[1], 0.75);

  assert.equal(hatch(), true);
  assert.equal(legendHatch(view), true);

  view.setFrame!(TIMES[0], TIMES[1], 0.25);

  assert.equal(hatch(), false);
  assert.equal(legendHatch(view), false);
});

test("the cached hatch is applied without repainting or rereading a step", async () => {
  const { view, images, flush } = mountField([COMPLETE, HAS_NO_DATA, COMPLETE]);
  await showFirstStep(view, flush);

  const created = images();

  for (const mix of [0.2, 0.4, 0.6, 0.8]) view.setFrame!(TIMES[0], TIMES[1], mix);

  assert.equal(images(), created);
  assert.equal(pendingReads.length, 0);
});

test("a step outside the axis drops the hatch at the midpoint", async () => {
  const { view, hatch, flush } = mountField([COMPLETE, HAS_NO_DATA, COMPLETE], "2026-10-01");
  view.show("colour");
  view.setTime(TIMES[1]);
  await flush();

  assert.equal(hatch(), true);

  view.setFrame!(TIMES[1], TIMES[2], 0.75);

  assert.equal(hatch(), false);
});

test("switching to dots and back resets the hatch to the shown step", async () => {
  const { view, hatch, flush } = mountField([COMPLETE, HAS_NO_DATA, COMPLETE]);
  await showFirstStep(view, flush);
  view.setFrame!(TIMES[0], TIMES[1], 0.75);

  assert.equal(hatch(), true);

  view.show("dots");
  await flush();
  view.show("colour");
  await flush();

  assert.equal(hatch(), false);
  assert.equal(legendHatch(view), false);
});

test("a palette change drops the cached hatch and redraws the shown step", async () => {
  const { view, hatch, flush } = mountField([COMPLETE, HAS_NO_DATA, COMPLETE]);
  await showFirstStep(view, flush);
  view.setFrame!(TIMES[0], TIMES[1], 0.75);

  assert.equal(hatch(), true);

  view.menu!.setPalette("climate");
  view.setFrame!(TIMES[0], TIMES[1], 0.75);

  assert.equal(hatch(), true);

  await flush();

  assert.equal(hatch(), false);
});

test("a pause at the next step shows its cached hatch before the read returns", async () => {
  const { view, hatch, opacities, flush } = mountField([COMPLETE, HAS_NO_DATA, COMPLETE]);
  await showFirstStep(view, flush);
  view.setFrame!(TIMES[0], TIMES[1], 0.4);

  view.setTime(TIMES[1]);

  assert.deepEqual(opacities().at(-1), [0, 0.8]);
  assert.equal(hatch(), true);

  await flush();
});

test("a failing incoming read lets the fade move on and the draw reports it", async () => {
  const { view, opacities, reports, flush } = mountField([COMPLETE, HAS_NO_DATA, COMPLETE]);
  await showFirstStep(view, flush, false);
  failedSteps.add(1);

  view.setFrame!(TIMES[0], TIMES[1], 0);
  await flush();

  assert.equal(view.isFrameReady!(TIMES[0], TIMES[1]), true);
  assert.equal(reports.length, 0);

  view.setFrame!(TIMES[0], TIMES[1], 0.5);

  assert.deepEqual(opacities().at(-1), [0.8, 0]);

  view.setFrame!(TIMES[1], TIMES[2], 0);
  await flush();

  assert.equal(reports.length, 1);
  assert.deepEqual(opacities().at(-1), [0, 0]);
});

test("after a failed step reports, the next good step fades in from nothing", async () => {
  const { view, opacities, reports, flush } = mountField([COMPLETE, HAS_NO_DATA, COMPLETE]);
  await showFirstStep(view, flush, false);

  failedSteps.add(1);
  view.setFrame!(TIMES[0], TIMES[1], 0);
  await flush();
  view.setFrame!(TIMES[1], TIMES[2], 0);
  await flush();

  assert.equal(reports.length, 1);

  view.setFrame!(TIMES[1], TIMES[2], 0);
  await flush();

  assert.equal(view.isFrameReady!(TIMES[1], TIMES[2]), true);

  view.setFrame!(TIMES[1], TIMES[2], 0.5);

  assert.deepEqual(
    opacities()
      .at(-1)!
      .toSorted((a, b) => a - b),
    [0, 0.4],
  );
});

test("a reverse scrub keeps each retained image's hatch through a hide and show", async () => {
  const { view, hatch, flush } = mountField([COMPLETE, HAS_NO_DATA, COMPLETE]);
  view.show("colour");
  view.setTime(TIMES[2]);
  await flush();

  view.setTime(TIMES[1]);
  await flush();
  view.setFrame!(TIMES[1], TIMES[2], 0);
  await flush();

  view.show("dots");
  view.show("colour");

  const reads = pendingReads.length;

  view.setFrame!(TIMES[1], TIMES[2], 0.25);

  assert.equal(hatch(), true);
  assert.equal(legendHatch(view), true);

  view.setFrame!(TIMES[1], TIMES[2], 0.75);

  assert.equal(hatch(), false);
  assert.equal(legendHatch(view), false);
  assert.equal(pendingReads.length, reads);

  await flush();
});

test("repeated frames never paint an image themselves", async () => {
  const { view, images, flush } = mountField([COMPLETE, COMPLETE, COMPLETE]);
  await showFirstStep(view, flush);

  const created = imageDataCount;
  const painted = images();

  for (const mix of [0, 0.3, 0.6, 0.9]) view.setFrame!(TIMES[1], TIMES[2], mix);

  assert.equal(imageDataCount, created);
  assert.equal(images(), painted);
});

test("a pause shows the painted step before its decoded read returns", async () => {
  const { view, opacities, flush } = mountField([COMPLETE, COMPLETE, COMPLETE]);
  await showFirstStep(view, flush);
  view.setFrame!(TIMES[0], TIMES[1], 0.5);

  view.setTime(TIMES[1]);

  assert.deepEqual(opacities().at(-1), [0, 0.8]);

  await flush();
});

test("isolines prepare traces the next step for the hidden source", async () => {
  const { view, flush } = mountIsolineField([COMPLETE, COMPLETE, COMPLETE]);
  view.show("isolines");
  view.setTime(TIMES[0]);
  await flush();

  await prepareStep(view, flush, TIMES[1]);

  assert.deepEqual(isolinePrepares(), [1]);
  assert.equal(view.isFrameReady!(TIMES[0], TIMES[1]), false);

  view.setFrame!(TIMES[0], TIMES[1], 0);

  assert.equal(view.isFrameReady!(TIMES[0], TIMES[1]), true);
});

test("isolines stall while the next set is not loaded", async () => {
  const { view, flush } = mountIsolineField([COMPLETE, COMPLETE, COMPLETE]);
  view.show("isolines");
  view.setTime(TIMES[0]);
  await flush();

  await prepareStep(view, flush, TIMES[1]);
  view.setFrame!(TIMES[0], TIMES[1], 0);
  (globalThis as Record<string, unknown>).isolineLoaded = false;

  try {
    assert.equal(view.isFrameReady!(TIMES[0], TIMES[1]), false);
  } finally {
    (globalThis as Record<string, unknown>).isolineLoaded = true;
  }

  assert.equal(view.isFrameReady!(TIMES[0], TIMES[1]), true);

  view.setFrame!(TIMES[0], TIMES[1], 0.5);

  assert.equal(isolineFrames().at(-1)?.mix, 0.5);
});

test("entry proceeds when the isolines miss their deadline", async (context) => {
  const { view, flush } = mountIsolineField([COMPLETE, COMPLETE, COMPLETE]);
  view.show("isolines");
  view.setTime(TIMES[0]);
  await flush();

  Object.assign(globalThis, { isolineLoaded: false });
  context.mock.timers.enable({ apis: ["setTimeout"] });

  const preparing = view.prepareEntry!(TIMES[0]);

  for (let turn = 0; turn < 20; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    pendingReads.splice(0).forEach((resolve) => resolve());
    context.mock.timers.tick(200);
  }

  await assert.doesNotReject(preparing);
});

test("isolines with equal steps do no work", async () => {
  const { view, flush } = mountIsolineField([COMPLETE, COMPLETE, COMPLETE]);
  view.show("isolines");
  view.setTime(TIMES[0]);
  await flush();

  const frames = isolineFrames().length;

  view.setFrame!(TIMES[0], TIMES[0], 0.5);

  assert.equal(isolineFrames().length, frames);
});

test("isolines fade to and from minus one", async () => {
  const { view, flush } = mountIsolineField([COMPLETE, COMPLETE, COMPLETE]);
  view.show("isolines");
  view.setTime(TIMES[1]);
  await flush();

  assert.equal(view.isFrameReady!(TIMES[1], "2026-11-01"), true);

  view.setFrame!(TIMES[1], "2026-11-01", 0.5);

  assert.deepEqual(isolineFrames().at(-1), { from: 1, to: -1, mix: 0.5 });

  view.setTime("2026-11-01");
  await prepareStep(view, flush, TIMES[1]);
  view.setFrame!("2026-11-01", TIMES[1], 0.5);

  assert.deepEqual(isolineFrames().at(-1), { from: -1, to: 1, mix: 0.5 });
});

test("isolines pause and scrub show one set at full opacity", async () => {
  const { view, flush } = mountIsolineField([COMPLETE, COMPLETE, COMPLETE]);
  view.show("isolines");
  view.setTime(TIMES[0]);
  await flush();

  const selects = isolineSelects().length;

  view.setTime(TIMES[1]);
  await flush();

  assert.ok(isolineValues().includes(1));
  assert.ok(isolineSelects().length >= selects);
});

test("isolines never set a partial opacity under reduced motion", async () => {
  const { view, flush } = mountIsolineField([COMPLETE, COMPLETE, COMPLETE]);
  view.show("isolines");
  view.setTime(TIMES[0]);
  await flush();
  await prepareStep(view, flush, TIMES[1]);

  useReducedMotion(true);

  try {
    view.setFrame!(TIMES[0], TIMES[1], 0.75);
    assert.equal(isolineFrames().at(-1)?.mix, 0);
  } finally {
    useReducedMotion(false);
  }
});

test("isolines reset both sources on settings change mid-fade", async () => {
  const { view, flush } = mountIsolineField([COMPLETE, COMPLETE, COMPLETE]);
  view.show("isolines");
  view.setTime(TIMES[0]);
  await flush();

  await prepareStep(view, flush, TIMES[1]);
  view.setFrame!(TIMES[0], TIMES[1], 0);
  view.setFrame!(TIMES[0], TIMES[1], 0.5);

  view.options.find((option) => option.label === "Smooth")!.set(false);
  await flush();

  assert.ok(isolineResets().includes("smooth"));
  assert.equal((globalThis.lastIsolineOverlay as { holds(n: number): boolean }).holds(1), false);
});

test("isolines reset both sources when toggled off mid-fade", async () => {
  const { view, flush } = mountIsolineField([COMPLETE, COMPLETE, COMPLETE]);
  view.show("isolines");
  view.setTime(TIMES[0]);
  await flush();

  await prepareStep(view, flush, TIMES[1]);
  view.setFrame!(TIMES[0], TIMES[1], 0);
  view.setFrame!(TIMES[0], TIMES[1], 0.5);

  view.show(null);

  assert.equal((globalThis.lastIsolineOverlay as { holds(n: number): boolean }).holds(0), false);
  assert.equal((globalThis.lastIsolineOverlay as { holds(n: number): boolean }).holds(1), false);
});

test("isolines keep at most two traced sets", async () => {
  const { view, flush } = mountIsolineField([COMPLETE, COMPLETE, COMPLETE, COMPLETE]);
  view.show("isolines");
  view.setTime(TIMES[0]);
  await flush();
  await prepareStep(view, flush, TIMES[1]);
  await prepareStep(view, flush, TIMES[2]);

  const overlay = globalThis.lastIsolineOverlay as { holds(n: number): boolean };
  const held = [0, 1, 2].filter((step) => overlay.holds(step));

  assert.ok(held.length <= 2);
});

test("isolines re-prepare a lost hidden set so play never stalls", async () => {
  const { view, flush } = mountIsolineField([COMPLETE, COMPLETE, COMPLETE]);
  view.show("isolines");
  view.setTime(TIMES[0]);
  await flush();

  await prepareStep(view, flush, TIMES[1]);
  view.setFrame!(TIMES[0], TIMES[1], 0);
  view.setFrame!(TIMES[0], TIMES[1], 0.5);

  const prepared = isolinePrepares().length;

  view.options.find((option) => option.label === "Smooth")!.set(false);

  const overlay = globalThis.lastIsolineOverlay as { holds(n: number): boolean };

  assert.equal(overlay.holds(1), false);

  view.setFrame!(TIMES[0], TIMES[1], 0.5);
  view.setFrame!(TIMES[0], TIMES[1], 0.5);
  await flush();

  assert.ok(isolinePrepares().length > prepared);

  view.setFrame!(TIMES[0], TIMES[1], 0);

  assert.equal(view.isFrameReady!(TIMES[0], TIMES[1]), true);
});

test("isolines fading in from minus one makes the lines visible", async () => {
  const { view, flush } = mountIsolineField([COMPLETE, COMPLETE, COMPLETE]);
  view.show("isolines");
  view.setTime(TIMES[0]);
  await flush();

  view.setTime("2026-11-01");
  await prepareStep(view, flush, TIMES[0]);
  view.setFrame!("2026-11-01", TIMES[0], 0.5);

  assert.equal((globalThis as Record<string, unknown[]>).isolineVisible.at(-1), true);
});

test("isolines forward play state to the overlay", async () => {
  const { view, flush } = mountIsolineField([COMPLETE, COMPLETE, COMPLETE]);
  view.show("isolines");
  view.setTime(TIMES[0]);
  await flush();

  view.setPlaying!(true);
  view.setPlaying!(false);

  assert.deepEqual(isolinePlaying(), [true, false]);
});

test("dots fade from the shown step to the armed next step by the mix", async () => {
  const { view, fades, flush } = mountField([COMPLETE, [4, 3, 2, 1], COMPLETE]);
  await showDotsStep(view, flush);

  const held = fades().at(-1)!;

  view.setFrame!(TIMES[0], TIMES[1], 0.5);

  const fade = fades().at(-1)!;

  assert.deepEqual(fade.from, held.from);
  assert.notDeepEqual(fade.to, fade.from);
  assert.equal(fade.mix, 0.5);
});

test("dots hold the shown step while the next one is not loaded", async () => {
  const { view, fades, flush } = mountField([COMPLETE, [4, 3, 2, 1], COMPLETE]);
  view.show("dots");
  view.setTime(TIMES[0]);
  await flush();

  const shown = fades().length;

  view.setFrame!(TIMES[0], TIMES[1], 0.5);

  assert.equal(fades().length, shown);
  assert.equal(view.isFrameReady!(TIMES[0], TIMES[1]), false);

  await flush();
});

test("dots stall until the next step is uploaded", async () => {
  const { view, flush } = mountField([COMPLETE, [4, 3, 2, 1], COMPLETE]);
  Object.assign(globalThis, { markUploads: false });
  view.show("dots");
  view.setTime(TIMES[0]);
  await flush();

  view.setFrame!(TIMES[0], TIMES[1], 0);
  await flush();
  view.setFrame!(TIMES[0], TIMES[1], 0);

  assert.equal(view.isFrameReady!(TIMES[0], TIMES[1]), false);

  Object.assign(globalThis, { markUploads: true });
  view.setFrame!(TIMES[0], TIMES[1], 0);

  assert.equal(view.isFrameReady!(TIMES[0], TIMES[1]), true);
});

test("dots with a failing next read let the fade move on", async () => {
  const { view, flush } = mountField([COMPLETE, [4, 3, 2, 1], COMPLETE]);
  view.show("dots");
  view.setTime(TIMES[0]);
  await flush();
  failedSteps.add(1);

  view.setFrame!(TIMES[0], TIMES[1], 0);
  await flush();

  assert.equal(view.isFrameReady!(TIMES[0], TIMES[1]), true);
});

test("dots with equal steps do no work and read nothing", async () => {
  const { view, fades, flush } = mountField([COMPLETE, COMPLETE, COMPLETE]);
  await showDotsStep(view, flush);

  const drawn = fades().length;

  view.setFrame!(TIMES[0], TIMES[0], 0.5);

  assert.equal(fades().length, drawn);
  assert.equal(pendingReads.length, 0);
});

test("dots fade out to a step outside the axis and in from one", async () => {
  const { view, fades, flush } = mountField([COMPLETE, COMPLETE, COMPLETE], "2026-10-01");
  view.show("dots");
  view.setTime(TIMES[1]);
  await flush();

  view.setFrame!(TIMES[1], TIMES[2], 0.5);

  assert.equal(fades().at(-1)!.to, null);
  assert.equal(fades().at(-1)!.mix, 0.5);

  view.setTime(TIMES[2]);
  view.setFrame!(TIMES[2], TIMES[0], 0);
  await flush();
  view.setFrame!(TIMES[2], TIMES[0], 0.5);

  assert.equal(fades().at(-1)!.from, null);
  assert.deepEqual(dotsCalls().at(-1), true);
});

test("dots hatch follows the step that shows more from the midpoint", async () => {
  const { view, hatch, flush } = mountField([COMPLETE, HAS_NO_DATA, COMPLETE]);
  await showDotsStep(view, flush);

  assert.equal(legendHatch(view), false);

  view.setFrame!(TIMES[0], TIMES[1], 0.25);

  assert.equal(hatch(), true);
  assert.equal(legendHatch(view), false);

  view.setFrame!(TIMES[0], TIMES[1], 0.75);

  assert.equal(legendHatch(view), true);

  view.setFrame!(TIMES[0], TIMES[1], 0.25);

  assert.equal(legendHatch(view), false);
});

test("a pause shows the next step's dots alone before its read returns", async () => {
  const { view, fades, flush } = mountField([COMPLETE, [4, 3, 2, 1], COMPLETE]);
  await showDotsStep(view, flush);

  const leaving = fades().at(-1)!.from;
  view.setFrame!(TIMES[0], TIMES[1], 0.6);

  const entering = fades().at(-1)!.to;

  view.setTime(TIMES[1]);

  assert.deepEqual(fades().at(-1), { from: entering, to: null, mix: 0 });
  assert.notDeepEqual(entering, leaving);

  await flush();
});

test("dots never ease under reduced motion", async () => {
  const { view, fades, flush } = mountField([COMPLETE, [4, 3, 2, 1], COMPLETE]);
  await showDotsStep(view, flush);
  useReducedMotion(true);

  try {
    view.setFrame!(TIMES[0], TIMES[1], 0.75);
    assert.equal(fades().at(-1)!.mix, 0);
  } finally {
    useReducedMotion(false);
  }
});

test("dots draw a step they were handed again without rereading it", async () => {
  const { view, fades, flush } = mountField([COMPLETE, [4, 3, 2, 1], COMPLETE]);
  await showDotsStep(view, flush);
  view.setFrame!(TIMES[0], TIMES[1], 0.5);

  const entering = fades().at(-1)!.to;
  view.setTime(TIMES[1]);
  await flush();

  assert.deepEqual(fades().at(-1), { from: entering, to: null, mix: 0 });
  assert.equal(pendingReads.length, 0);
});

test("entry warms the real source even when the image is already held", async () => {
  const { view, flush } = mountField([COMPLETE, COMPLETE, COMPLETE]);
  await showFirstStep(view, flush);
  Object.assign(globalThis, { warmedIds: [] });

  const warming = view.prepareEntry!(TIMES[0]);
  await flush();
  await warming;

  assert.ok((globalThis as { warmedIds: unknown[] }).warmedIds.length > 0);
});

test("an aborted entry settles at once without warming", async () => {
  const { view, flush } = mountField([COMPLETE, COMPLETE, COMPLETE]);
  await showFirstStep(view, flush);
  Object.assign(globalThis, { warmedIds: [] });

  const controller = new AbortController();
  controller.abort();
  await view.prepareEntry!(TIMES[0], controller.signal);

  assert.equal((globalThis as { warmedIds: unknown[] }).warmedIds.length, 0);
});

test("entry warms the shared mask so the readout needs no second fetch", async () => {
  const { view, flush } = mountIsolineField(READOUT_STEPS);
  view.show("isolines");
  view.setTime(TIMES[0]);
  await flush();

  const warming = view.prepareEntry!(TIMES[0]);
  await flush();
  await warming;

  assert.equal(view.readout!(0.5, 1.5)?.text, "1");
  assert.equal((globalThis as { maskCalls: unknown }).maskCalls, 1);

  // A delayed replacement paint keeps the previous value without another mask request.
  view.setTime(TIMES[1]);

  assert.equal(view.readout!(0.5, 1.5)?.text, "1");
  assert.equal((globalThis as { maskCalls: unknown }).maskCalls, 1);

  await flush();

  assert.equal(view.readout!(0.5, 1.5)?.text, "10");
  assert.equal((globalThis as { maskCalls: unknown }).maskCalls, 1);
});

test("a hidden readout decodes on demand while Show all layers asks", async () => {
  const { view, flush } = mountIsolineField(READOUT_STEPS);
  view.show("isolines");
  view.setTime(TIMES[0]);
  await flush();
  view.show(null);

  assert.equal(view.readout!(0.5, 1.5), null);

  let calls = 0;
  const hiddenOptions: ReadoutOptions = { showHidden: true, onReady: () => calls++ };

  assert.deepEqual(view.readout!(0.5, 1.5, hiddenOptions), {
    title: "Rainfall",
    text: "Loading",
    unit: "",
    sourceNote: null,
  });

  await flush();

  assert.ok(calls >= 1);
  assert.equal(view.readout!(0.5, 1.5, hiddenOptions)?.text, "1");
  assert.equal(view.readout!(0.5, 1.5), null);
});

test("a hidden readout ignores a stale step and reports a failed one", async () => {
  const { view, flush } = mountIsolineField(READOUT_STEPS);
  view.show("isolines");
  view.setTime(TIMES[0]);
  await flush();
  view.show(null);

  const hiddenOptions: ReadoutOptions = { showHidden: true };
  view.readout!(0.5, 1.5, hiddenOptions);
  view.setTime(TIMES[1]);
  await flush();

  // The late first step stays cached but silent, while the current step still loads.
  assert.equal(view.readout!(0.5, 1.5, hiddenOptions)?.text, "Loading");
  await flush();

  assert.equal(view.readout!(0.5, 1.5, hiddenOptions)?.text, "10");

  failedSteps.add(2);
  view.setTime(TIMES[2]);
  view.readout!(0.5, 1.5, hiddenOptions);
  await flush();

  assert.equal(view.readout!(0.5, 1.5, hiddenOptions)?.text, "No data");
});

test("a marker read reports a date before the first step as No data and Inspect gets null", async () => {
  const { view, flush } = mountIsolineField(READOUT_STEPS);
  view.show("isolines");
  view.setTime(TIMES[0]);
  await flush();
  view.setTime("2020-01-01");
  view.readout!(0.5, 1.5, { reportMissing: true });
  await flush();

  assert.equal(view.readout!(0.5, 1.5, { reportMissing: true })?.text, "No data");
  assert.equal(view.readout!(0.5, 1.5), null);
});

const MARKER: ReadoutOptions = { reportMissing: true };

test("a marker read follows the displayed step into a date past the end of the axis", async () => {
  const { view, flush } = mountWithEncodings(READOUT_STEPS, ["ramp"], "2026-10-01");
  await showFirstStep(view, flush);
  view.setTime(TIMES[1]);
  await flush();
  await startReadout(view, flush);
  view.setFrame!(TIMES[1], TIMES[2], 0);
  await flush();

  view.setFrame!(TIMES[1], TIMES[2], 0.25);
  assert.equal(view.readout!(0.5, 1.5, MARKER)?.text, "10");

  view.setFrame!(TIMES[1], TIMES[2], 0.75);
  assert.equal(view.readout!(0.5, 1.5, MARKER)?.text, "No data");
  assert.equal(view.readout!(0.5, 1.5), null);
});

test("a marker read follows the displayed step out of a date before the axis", async () => {
  const { view, flush } = mountWithEncodings(READOUT_STEPS, ["ramp"], "2026-11-01", TIMES.slice(1));
  view.show("colour");
  view.setTime("2026-08-01");
  view.readout!(0.5, 1.5, MARKER);
  await flush();
  view.setFrame!("2026-08-01", TIMES[1], 0);
  await flush();

  view.setFrame!("2026-08-01", TIMES[1], 0.25);
  assert.equal(view.readout!(0.5, 1.5, MARKER)?.text, "No data");

  view.setFrame!("2026-08-01", TIMES[1], 0.75);
  assert.equal(view.readout!(0.5, 1.5, MARKER)?.text, "1");
});

test("a marker read of a missing step gives no reading outside the grid or area", async () => {
  const { view, flush } = mountWithEncodings(READOUT_STEPS, ["ramp"], "2026-10-01");
  (globalThis as Record<string, unknown>).fieldMask = Uint8Array.of(1, 0, 1, 1);
  await showFirstStep(view, flush);
  await startReadout(view, flush);
  view.setTime(TIMES[2]);

  assert.equal(view.readout!(0.5, 1.5, MARKER)?.text, "No data");
  assert.equal(view.readout!(2.5, 1.5, MARKER), null);
  assert.equal(view.readout!(1.5, 1.5, MARKER), null);

  view.show(null);
  const hidden: ReadoutOptions = { ...MARKER, showHidden: true };
  view.readout!(0.5, 1.5, hidden);
  await flush();

  assert.equal(view.readout!(0.5, 1.5, hidden)?.text, "No data");
  assert.equal(view.readout!(2.5, 1.5, hidden), null);
  assert.equal(view.readout!(1.5, 1.5, hidden), null);
});

test("a marker read of a missing step waits for an unknown mask and then calls back", async () => {
  const { view, flush } = mountWithEncodings(READOUT_STEPS, ["ramp"], "2026-10-01");
  view.show("colour");
  view.setTime(TIMES[2]);
  let calls = 0;
  const options: ReadoutOptions = { ...MARKER, onReady: () => calls++ };

  assert.equal(view.readout!(0.5, 1.5, options), null);
  await flush();

  assert.equal(calls, 1);
  assert.equal(view.readout!(0.5, 1.5, options)?.text, "No data");
});

test("destroying the layer drops a missing-step read still waiting for the mask", async () => {
  const { view, flush } = mountWithEncodings(READOUT_STEPS, ["ramp"], "2026-10-01");
  view.show("colour");
  view.setTime(TIMES[2]);
  let calls = 0;
  const options: ReadoutOptions = { ...MARKER, onReady: () => calls++ };

  assert.equal(view.readout!(0.5, 1.5, options), null);
  view.destroy();
  await flush();

  assert.equal(calls, 0);
});

async function prepareStep(
  view: ReturnType<typeof createSeriesView>,
  flush: () => Promise<void>,
  time: string,
) {
  const preparing = view.prepare!(time);
  await flush();
  await preparing;
}

const failedSteps = new Set<number>();
const pendingReads: (() => void)[] = [];
let imageDataCount = 0;

function legendHatch(view: ReturnType<typeof createSeriesView>) {
  const { children } = (view.legend() as unknown as { shown: { children: unknown[] } }).shown;

  return children.includes("hatch");
}

async function showDotsStep(view: ReturnType<typeof createSeriesView>, flush: () => Promise<void>) {
  view.show("dots");
  view.setTime(TIMES[0]);
  await flush();

  view.setFrame!(TIMES[0], TIMES[1], 0);
  await flush();
  view.setFrame!(TIMES[0], TIMES[1], 0);
}

test("the readout reports the drawn step's cell value with its unit", async () => {
  const { view, flush } = mountWithEncodings([COMPLETE, HAS_NO_DATA], ["ramp"]);
  await showFirstStep(view, flush);
  view.readout!(0.5, 1.5);
  await flush();

  assert.deepEqual(view.readout!(0.5, 1.5), {
    title: "Rainfall",
    text: "1",
    unit: "mm",
    sourceNote: null,
  });
  assert.equal(view.readout!(1.5, 0.5)?.text, "4");
  assert.equal(view.readout!(2, 0)?.text, "4");

  view.setTime(TIMES[1]);
  await flush();

  assert.equal(view.readout!(0.5, 1.5)?.text, "No data");
  assert.equal(view.readout!(0.5, 1.5)?.unit, "");
});

const READOUT_STEPS = [
  [1, 2, 3, 4],
  [10, 20, 30, 40],
  [100, 200, 300, 400],
];

// The first call starts the lazy area mask read, which a later call then finds loaded.
async function startReadout(view: ReturnType<typeof createSeriesView>, flush: () => Promise<void>) {
  view.readout!(0.5, 1.5);
  await flush();
}

function readoutText(view: ReturnType<typeof createSeriesView>) {
  return view.readout!(0.5, 1.5)?.text;
}

test("a colour readout follows the step the fade displays and not the one that loaded", async () => {
  const { view, flush } = mountWithEncodings(READOUT_STEPS, ["ramp"]);
  await showFirstStep(view, flush);
  await startReadout(view, flush);

  view.setFrame!(TIMES[0], TIMES[1], 0.25);
  assert.equal(readoutText(view), "1");

  view.setFrame!(TIMES[0], TIMES[1], 0.75);
  assert.equal(readoutText(view), "10");

  view.setFrame!(TIMES[0], TIMES[1], 1);
  assert.equal(readoutText(view), "10");

  view.setTime(TIMES[1]);
  await flush();
  assert.equal(readoutText(view), "10");

  view.setFrame!(TIMES[1], TIMES[2], 0.75);
  assert.equal(readoutText(view), "10");
});

test("a readout keeps the displayed step while the next step's paint is delayed", async () => {
  const { view, flush } = mountWithEncodings(READOUT_STEPS, ["ramp"]);
  await showFirstStep(view, flush, false);
  await startReadout(view, flush);
  assert.equal(readoutText(view), "1");

  view.setTime(TIMES[1]);
  assert.equal(readoutText(view), "1");

  await flush();
  assert.equal(readoutText(view), "10");
});

test("a readout asked before the area mask loads calls back once when it has", async () => {
  const { view, flush } = mountWithEncodings(READOUT_STEPS, ["ramp"]);
  await showFirstStep(view, flush);
  let calls = 0;
  const onReady = () => calls++;

  assert.equal(view.readout!(0.5, 1.5, { onReady }), null);
  assert.equal(view.readout!(0.5, 1.5, { onReady }), null);
  await flush();

  assert.equal(calls, 1);
  assert.equal(view.readout!(0.5, 1.5, { onReady })?.text, "1");
  assert.equal(calls, 1);
});

test("a readout asked before any paint calls back once when the paint is shown", async () => {
  const { view, flush } = mountWithEncodings(READOUT_STEPS, ["ramp"]);
  view.show("colour");
  let calls = 0;
  const onReady = () => calls++;

  assert.equal(view.readout!(0.5, 1.5, { onReady }), null);
  assert.equal(view.readout!(0.5, 1.5, { onReady }), null);
  view.setFrame!(TIMES[0], TIMES[1], 0);
  await flush();

  assert.equal(calls, 1);
});

test("a readout on old values calls back once when the replacement paint lands", async () => {
  const { view, flush } = mountWithEncodings(READOUT_STEPS, ["ramp"]);
  await showFirstStep(view, flush, false);
  await startReadout(view, flush);
  let calls = 0;
  const onReady = () => calls++;

  view.setTime(TIMES[1]);

  assert.equal(view.readout!(0.5, 1.5, { onReady })?.text, "1");
  assert.equal(view.readout!(0.5, 1.5, { onReady })?.text, "1");
  assert.equal(calls, 0);

  await flush();

  assert.equal(calls, 1);
  assert.equal(view.readout!(0.5, 1.5, { onReady })?.text, "10");
  assert.equal(calls, 1);
});

test("a source note read calls back once when its chunk of codes arrives", async () => {
  const layer = {
    id: "rain",
    fallback_sources: [{ name: "ERA5" }],
    time: { chunks: [{ href: "chunk", first: 0, count: 3 }] },
    arrays: { source: { path: "source" } },
  } as unknown as LayerDoc;
  Object.assign(globalThis, { sourceCodes: Uint8Array.of(1, 2, 3, 1) });
  const noteOf = createSourceNoteReader(layer, async () => ({}) as never);
  let calls = 0;
  const onReady = () => calls++;

  try {
    assert.equal(noteOf(0, 1, onReady), null);
    assert.equal(noteOf(0, 1, onReady), null);
    await new Promise((resolve) => setTimeout(resolve, 5));

    assert.equal(calls, 1);
    assert.equal(noteOf(0, 1, onReady), "ERA5");
    assert.equal(calls, 1);
  } finally {
    Reflect.deleteProperty(globalThis, "sourceCodes");
  }
});

test("a readout never shows a step whose paint was aborted by a newer one", async () => {
  const { view, flush } = mountWithEncodings(READOUT_STEPS, ["ramp"]);
  await showFirstStep(view, flush, false);
  await startReadout(view, flush);

  view.setTime(TIMES[1]);
  view.setTime(TIMES[2]);
  assert.equal(readoutText(view), "1");

  await flush();
  assert.equal(readoutText(view), "100");
});

test("a readout survives hiding and returning to a retained step", async () => {
  const { view, flush } = mountWithEncodings(READOUT_STEPS, ["ramp"]);
  await showFirstStep(view, flush);
  await startReadout(view, flush);

  view.setTime("2000-01-01");
  assert.equal(view.readout!(0.5, 1.5), null);

  view.setTime(TIMES[0]);
  assert.equal(readoutText(view), "1");
});

test("a dots readout follows the displayed step through a fade", async () => {
  const { view, flush } = mountField(READOUT_STEPS);
  await showDotsStep(view, flush);
  await startReadout(view, flush);

  view.setFrame!(TIMES[0], TIMES[1], 0.25);
  assert.equal(readoutText(view), "1");

  view.setFrame!(TIMES[0], TIMES[1], 0.75);
  assert.equal(readoutText(view), "10");
});

test("an isoline readout follows the displayed step through a fade", async () => {
  const { view, flush } = mountIsolineField(READOUT_STEPS);
  view.show("isolines");
  view.setTime(TIMES[0]);
  await flush();
  await prepareStep(view, flush, TIMES[1]);
  await startReadout(view, flush);
  view.setFrame!(TIMES[0], TIMES[1], 0);

  view.setFrame!(TIMES[0], TIMES[1], 0.25);
  assert.equal(readoutText(view), "1");

  view.setFrame!(TIMES[0], TIMES[1], 0.75);
  assert.equal(readoutText(view), "10");
});

test("repeated readouts reuse one reading object and its text", async () => {
  const { view, flush } = mountWithEncodings(READOUT_STEPS, ["ramp"]);
  await showFirstStep(view, flush);
  await startReadout(view, flush);

  const first = view.readout!(0.5, 1.5);
  const again = view.readout!(0.5, 1.5);
  const other = view.readout!(1.5, 1.5);

  assert.equal(again, first);
  assert.equal(other, first);
  assert.equal(other?.text, "2");
});

test("the readout is empty outside the grid, outside the area and before a step is drawn", async () => {
  const { view, flush } = mountWithEncodings([COMPLETE], ["ramp"]);
  (globalThis as Record<string, unknown>).fieldMask = Uint8Array.of(1, 0, 1, 1);

  assert.equal(view.readout!(0.5, 1.5), null);

  await showFirstStep(view, flush);
  view.readout!(0.5, 1.5);
  await flush();

  assert.equal(view.readout!(0.5, 1.5)?.text, "1");
  assert.equal(view.readout!(1.5, 1.5), null);
  assert.equal(view.readout!(2.5, 1.5), null);
  assert.equal(view.readout!(0.5, 2.5), null);

  view.show(null);

  assert.equal(view.readout!(0.5, 1.5), null);
});

async function showFirstStep(
  view: ReturnType<typeof createSeriesView>,
  flush: () => Promise<void>,
  armNext = true,
) {
  view.show("colour");
  view.setFrame!(TIMES[0], TIMES[1], 0);
  await flush();

  if (!armNext) return;

  view.setFrame!(TIMES[0], TIMES[1], 0);
  await flush();
}

function mountField(steps: number[][], end = "2026-11-01") {
  return mountWithEncodings(steps, ["ramp", "dots"], end);
}

function mountIsolineField(steps: number[][], end = "2026-11-01") {
  return mountWithEncodings(steps, ["ramp", "isolines"], end);
}

function dotsCalls(): boolean[] {
  return (globalThis as Record<string, boolean[]>).dotsCalls ?? [];
}

function isolinePrepares(): number[] {
  return (globalThis as Record<string, number[]>).isolinePrepares ?? [];
}

function isolineFrames(): { from: number; to: number; mix: number }[] {
  return (
    (globalThis as Record<string, { from: number; to: number; mix: number }[]>).isolineFrames ?? []
  );
}

function isolineValues(): number[] {
  return (globalThis as Record<string, number[]>).isolineValues ?? [];
}

function isolineSelects(): number[] {
  return (globalThis as Record<string, number[]>).isolineSelects ?? [];
}

function isolineResets(): string[] {
  return (globalThis as Record<string, string[]>).isolineResets ?? [];
}

function isolinePlaying(): boolean[] {
  return (globalThis as Record<string, boolean[]>).isolinePlaying ?? [];
}

function useReducedMotion(matches: boolean) {
  const target = globalThis as unknown as Record<string, unknown>;
  if (matches) {
    target.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  } else {
    Reflect.deleteProperty(target, "matchMedia");
  }
}

const MANY_TIMES = ["2026-05-01", "2026-06-01", "2026-07-01", "2026-08-01", "2026-09-01"];
const MANY_STEPS = [
  [1, 1, 1, 1],
  [2, 2, 2, 2],
  [3, 3, 3, 3],
  [4, 4, 4, 4],
  [5, 5, 5, 5],
];

test("silent loads evict past steps so a revisit loads anew", async () => {
  const { view, flush } = mountWithEncodings(
    MANY_STEPS,
    ["ramp", "isolines"],
    "2026-10-01",
    MANY_TIMES,
  );
  view.show("isolines");
  view.setTime(MANY_TIMES[0]);
  await flush();
  view.show(null);

  const hiddenOptions: ReadoutOptions = { showHidden: true };
  for (const time of MANY_TIMES) {
    view.setTime(time);
    view.readout!(0.5, 1.5, hiddenOptions);
    await flush();
  }

  assert.equal(view.readout!(0.5, 1.5, hiddenOptions)?.text, "5");

  // The first step fell out of the bounded cache, so revisiting loads it anew.
  view.setTime(MANY_TIMES[0]);

  let calls = 0;
  const counting: ReadoutOptions = { showHidden: true, onReady: () => calls++ };

  assert.equal(view.readout!(0.5, 1.5, counting)?.text, "Loading");

  await flush();

  assert.equal(calls, 1);
  assert.equal(view.readout!(0.5, 1.5, counting)?.text, "1");
});

test("a rejected mask ends hidden and drawn reads without further callbacks", async () => {
  Object.assign(globalThis, { fieldMaskError: new Error("mask unreadable") });

  try {
    const { view, flush } = mountIsolineField(READOUT_STEPS);
    view.show("isolines");
    view.setTime(TIMES[0]);
    await flush();

    let drawnCalls = 0;
    assert.equal(view.readout!(0.5, 1.5, { onReady: () => drawnCalls++ }), null);

    await flush();

    assert.equal(drawnCalls, 0);

    view.show(null);

    let calls = 0;
    const hiddenOptions: ReadoutOptions = { showHidden: true, onReady: () => calls++ };

    assert.equal(view.readout!(0.5, 1.5, hiddenOptions)?.text, "No data");

    await flush();

    assert.equal(calls, 0);
    assert.equal(view.readout!(0.5, 1.5, hiddenOptions)?.text, "No data");
  } finally {
    Reflect.deleteProperty(globalThis, "fieldMaskError");
  }
});

function mountWithEncodings(
  steps: number[][],
  encodings: string[],
  end = "2026-11-01",
  times: string[] = TIMES,
) {
  const reports: unknown[] = [];
  failedSteps.clear();
  pendingReads.length = 0;
  imageDataCount = 0;

  Object.assign(globalThis, {
    failedSteps,
    pendingReads,
    maskCalls: 0,
    stepValues: steps.map((values) => Float32Array.from(values)),
    fieldMask: Uint8Array.of(1, 1, 1, 1),
    hatchCalls: [],
    markFades: [],
    markUploaded: new Set(),
    markUploads: true,
    dotsCalls: [],
    capturedOpacities: [],
    isolinePrepares: [],
    isolineFrames: [],
    isolineValues: [],
    isolineSelects: [],
    isolineResets: [],
    isolineVisible: [],
    isolinePlaying: [],
    isolineLoaded: true,
    ImageData: class {
      constructor() {
        imageDataCount += 1;
      }
    },
  });

  Reflect.deleteProperty(globalThis, "matchMedia");
  Reflect.deleteProperty(globalThis, "lastIsolineOverlay");

  const layer = {
    id: "rain",
    title: "Rainfall",
    units: "mm",
    grid: { bbox: [0, 0, 2, 2], nx: 2, ny: 2, res: 1 },
    style: { palette: "ink-blue", stops: [0, 10], encodings },
    time: { step: "P1M", values: times, end, method: null, chunks: [] },
    data: { href: "piece" },
    arrays: {},
  } as unknown as LayerDoc;
  const view = createSeriesView({
    map: { setPaintProperty() {}, addLayer() {}, getZoom: () => 3, getPixelRatio: () => 1 },
    openPiece: async () => ({}),
    layer,
    shift: 0,
    slots: {},
    changeDisplay() {},
    report: (error: unknown) => {
      reports.push(error);
      return () => {};
    },
  } as unknown as LayerContext);
  const captured = globalThis as unknown as {
    hatchCalls: boolean[];
    capturedOpacities: [number, number][];
    markFades: { from: number[] | null; to: number[] | null; mix: number }[];
  };

  return {
    view,
    reports,
    hatch: () => captured.hatchCalls.at(-1),
    fades: () => captured.markFades,
    opacities: () => captured.capturedOpacities,
    images: () => imageDataCount,
    async flush() {
      for (let round = 0; round < 3; round += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        pendingReads.splice(0).forEach((resolve) => resolve());
      }

      await new Promise((resolve) => setTimeout(resolve, 5));
    },
  };
}
