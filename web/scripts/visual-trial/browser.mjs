/** Launches headless Chromium and measures a spot at its zooms through the page's MapLibre map. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { chromium } from "playwright-core";

import { installCache } from "./cache.mjs";
import {
  CHART_ATTRIBUTION_CHECK,
  CHART_EDITOR_CONTROLS,
  CHART_GALLERY_BAR_BOUNDS_CHECK,
  CHART_GALLERY_CONTROLS,
  CHART_GALLERY_REFERENCE_BOUNDS_CHECK,
  CHART_GALLERY_TICK_BOUNDS_CHECK,
  CHART_OVERFLOW_CHECK,
  CHART_REFERENCE_BOUNDS_CHECK,
  CHART_RENDERED_CHECK,
  CHART_TICK_BOUNDS_CHECK,
  chartOpeningRecord,
  controlDisplay,
  LAYOUT_CONTROLS,
  LAYOUT_EDITOR,
  layoutRecord,
  layoutViewports,
  requiredInState,
  spreadPoints,
  viewportLabel,
} from "./layout.mjs";
import {
  CONTOUR_LABEL_PATTERN,
  classifyFailure,
  contourLegend,
  deltaZoomBands,
  detectFlashes,
  FLASH_GRID_COLS,
  FLASH_GRID_ROWS,
  isSettled,
  medianZoomBands,
  slug,
  spotStartZoom,
  summarizeZoomSweep,
  viewRecord,
  zoomBandRecord,
  zoomLabel,
  zoomSweepRange,
} from "./measure.mjs";

const TOOL_DIRS = [
  process.env.SOE_TRIAL_BROWSER_DIR,
  path.join(os.homedir(), ".cache/soe-visual-trial"),
  "/tmp/opencode/m5-visual-tools",
];
const BROWSER_NAME = "chrome-headless-shell";
const LIBS_SUBDIR = "libs/usr/lib/x86_64-linux-gnu";

// Headless SwiftShader fails when a display is set because it requests a display surface.
const DISPLAY_ENV_VARS = ["DISPLAY", "WAYLAND_DISPLAY"];

const VIEWPORT_PX = { width: 1280, height: 800 };
const OUTLINE_LAYER_ID = "soe-area-outline";
const SCENE_READY_TIMEOUT_MS = 90 * 1000;
const PAN_DURATION_MS = 2 * 1000;
const PAN_DISTANCE_PX = 160;
const HTTP_CACHE_DIR = path.resolve(import.meta.dirname, "../../.trial-cache/http");
export const VIEW_TIMEOUT_MS = 60 * 1000;
// A jump lands exactly, so anything further off means the entry flight overwrote it.
const SAMPLED_ZOOM_TOLERANCE = 0.05;

const LANDCOVER_COLOUR = "esa_worldcover";
/** Land Cover selectors accept old and new bundle title casing. */
export const LANDCOVER_CARD_TEXT = /Land [Cc]over/;
export const LANDCOVER_EDIT_BUTTON = /^Edit Land [Cc]over(?: ·|$)/;
export const LANDCOVER_SHOW_SWITCH = /^Show Land [Cc]over(?: ·|$)/;
export const LANDCOVER_EDIT_MENU = /^Edit Land [Cc]over$/;
const BLEND_UNIT = "blend";
const BLEND_HALVES = ["chirps_monthly", "era5land_temperature"];

const ATTRIBUTION_SCOPE = ".maplibregl-ctrl-attrib";
const SCALE_SCOPE = ".maplibregl-ctrl-scale";
const HIT_TEXT_CHARS = 40; // Clipped element text keeps layout records to one short line.
const BODY_TEXT_CHARS = 200; // Visible app status stays a short excerpt in setup errors.

/** Launches Chromium from the first tool directory that has one. Throws a hint if none does. */
export async function launchBrowser() {
  const { executablePath, directory } = selectedBrowser();

  return chromium.launch({
    executablePath,
    env: launchEnv(path.join(directory, LIBS_SUBDIR)),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
  });
}

/** Returns the selected Chromium executable. Throws a hint when none is installed. */
export function browserExecutable() {
  return selectedBrowser().executablePath;
}

function selectedBrowser() {
  for (const directory of TOOL_DIRS.filter(Boolean)) {
    const executablePath = findExecutable(path.join(directory, "browsers"));
    if (executablePath) return { executablePath, directory };
  }

  throw new Error("no Chromium found; run web/scripts/visual-trial/setup.sh");
}

function launchEnv(libraries) {
  const env = { ...process.env };

  for (const name of DISPLAY_ENV_VARS) delete env[name];

  const libraryPath = [fs.existsSync(libraries) ? libraries : null, process.env.LD_LIBRARY_PATH];
  env.LD_LIBRARY_PATH = libraryPath.filter(Boolean).join(":");

  return env;
}

function findExecutable(browsersDir) {
  if (!fs.existsSync(browsersDir)) return null;

  const entries = fs.readdirSync(browsersDir, { recursive: true });
  const match = entries.find((entry) => path.basename(entry) === BROWSER_NAME);

  return match ? path.join(browsersDir, match) : null;
}

/** Probes blank-page WebGL2 before scene work and reports the selected browser. */
export async function preflightWebGL(system = {}) {
  const {
    findPath: find = browserExecutable,
    openBrowser: open = launchBrowser,
    openBlank = (browser) => browser.newContext(),
  } = system;
  const executablePath = find();
  const browser = await open();

  try {
    const context = await openBlank(browser);

    try {
      const page = await context.newPage();

      try {
        await page.goto("about:blank");

        const probe = await page.evaluate(checkWebGL2);
        const version = browserVersion(browser);
        const probeLabel = probe.ok ? "ok" : "missing";
        console.error("trial browser", executablePath, `Chromium ${version} WebGL2 ${probeLabel}`);

        if (probe.ok) return { executablePath, version };

        const hint = "reinstall with web/scripts/visual-trial/setup.sh";
        throw new Error(`WebGL2 unavailable in ${executablePath} (Chromium ${version}); ${hint}`);
      } finally {
        await page.close();
      }
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
}

function browserVersion(browser) {
  if (typeof browser.version === "function") return browser.version();

  return "unknown";
}

function checkWebGL2() {
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2");
  if (!gl) return { ok: false };

  return { ok: true, version: gl.getParameter(gl.VERSION) };
}

/** Creates a context that exposes map diagnostics and scene readiness without app edits. */
export async function newContext(browser, viewport = VIEWPORT_PX) {
  const context = await browser.newContext({ viewport });
  await context.addInitScript(exposeMap);
  await exposeMapModule(context);
  await exposeSceneReadiness(context);
  await exposeLayerReadiness(context);

  return context;
}

async function exposeMapModule(context) {
  await context.route("**/src/map.ts*", async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    const exposed = source.replace(/const map = new (\w+)\(/, "const map = window.__map = new $1(");
    if (exposed === source) throw new Error("src/map.ts no longer creates `const map = new …(`");

    await route.fulfill({ response, body: exposed });
  });
}

async function exposeSceneReadiness(context) {
  await context.route("**/src/scene-mode.ts*", async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    const masked = source.replace(
      /this\.isShown = true;/,
      "window.__trialMaskReady = true;\nthis.isShown = true;",
    );
    if (masked === source) throw new Error("scene mask readiness hook no longer matches");

    // The flight starts after preparation completes, so its landing is a separate signal.
    const exposed = masked.replace(
      /flight\.hold\(\);/,
      "window.__trialFlightLanded = true;\nflight.hold();",
    );
    if (exposed === masked) throw new Error("scene flight readiness hook no longer matches");

    await route.fulfill({ response, body: exposed });
  });
}

async function exposeLayerReadiness(context) {
  await context.route("**/src/view.ts*", async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    const exposed = source.replace(
      /const layerIds = currentLayerIds\(\);/,
      `window.__trialLayersReady = false;
      Promise.all(views.map((view) => view.ready)).then(() => {
        window.__trialLayersReady = views.length === scene.layers.length;
      }).catch((error) => window.__trialErrors.push(String(error)));
      const layerIds = currentLayerIds();`,
    );
    if (exposed === source) throw new Error("scene layer readiness hook no longer matches");

    await route.fulfill({ response, body: exposed });
  });
}

/** Measures every zoom of the spot in a new page of the context; returns one record per zoom. */
export async function trialSpot(context, appUrl, spot, sceneId, options) {
  if (spot.zoom) return trialZoomSpot(context, appUrl, spot, sceneId, options);
  if (spot.layout) return trialLayout(context, appUrl, spot, sceneId, options);
  if (spot.landcover) return trialLandcover(context, appUrl, spot, sceneId, options);

  return trialPage(context, appUrl, spot, sceneId, options);
}

// One sweep per variant on the same bundle, so only the named difference varies.
export const ZOOM_VARIANTS = [
  "all",
  "labels-on",
  "no-terrain",
  "colour-swap",
  "mask-hidden",
  "pixel-ratio-2",
  "freeze-off",
  "fast-class-on",
  "fast-hatch-on",
  "bake-on",
  "max-pixel-ratio-1",
  "contour-max-11",
];
const ZOOM_BASELINE = "all";
// A wheel notch is 120 px as on most mouse drivers, and a burst of notches is one quick flick.
const WHEEL_NOTCH_PX = 120;
const WHEEL_NOTCHES_PER_BURST = 3;
const WHEEL_NOTCH_GAP_MS = 350;
const WHEEL_BURST_PAUSE_MS = 1500;
const WHEEL_MAX_BURSTS = 8;
const WHEEL_LEVELS = 3;
// Each frame is a PNG held in the page until the sweep ends, so the count stays bounded.
const MAX_CAPTURE_FRAMES = 600;
const ZOOM_REPEATS_FALLBACK = 3;
const MAP_DETAILS_SWITCH = "Show Map details";
const MASK_LAYER_ID = "soe-scene-mask";
const FADE_LAYER_ID = "soe-scene-fade";

/** Sweeps one spot through every zoom variant; returns one record per band and variant. */
export async function trialZoomSpot(context, appUrl, spot, sceneId, options = {}) {
  const page = await context.newPage();
  const requests = trackRequests(page);

  try {
    if (options.frames) {
      return await captureZoomSpot(page, requests, appUrl, spot, sceneId, options);
    }

    const direction = options.direction ?? "in";
    const medians = {};
    const counts = {};

    for (const variant of ZOOM_VARIANTS) {
      try {
        await openZoomScene(page, appUrl, sceneId, spot, variant);

        const { sample, timedOut } = await settledSample(page);

        if (!sample || timedOut) {
          medians[variant] = null;
          counts[variant] = zoomFailedRecord(spot, sceneId, variant, "never settled");
          continue;
        }

        await setupZoomVariant(page, variant);

        const repeats = [];
        const requestCounts = [];

        for (let repeat = 0; repeat < zoomRepeats(); repeat += 1) {
          requests.take();

          const sweep = await page.evaluate(zoomSweep, zoomSweepRange(sample.zoom, direction));
          requestCounts.push(requests.take());
          repeats.push(summarizeZoomSweep({ ...sweep, fittedZoom: sample.zoom }));
        }

        medians[variant] = medianZoomBands(repeats);
        counts[variant] = medianCounts(requestCounts, repeats.length);
      } catch (error) {
        medians[variant] = null;
        counts[variant] = zoomFailedRecord(spot, sceneId, variant, error.message.split("\n")[0]);
      }
    }

    return zoomVariantRecords(spot, sceneId, medians, counts);
  } finally {
    requests.stop();
    await page.close();
  }
}

/**
 * Zooms one spot with real mouse wheel events on the baseline variant and saves every rendered
 * frame as a PNG. The wheel drives MapLibre's own animated zoom, so tile replacement behaves
 * as it does for a user instead of stepping the camera with jumpTo.
 */
async function captureZoomSpot(page, requests, appUrl, spot, sceneId, options) {
  const direction = options.direction ?? "in";

  await openZoomScene(page, appUrl, sceneId, spot, ZOOM_BASELINE);
  await waitForEntry(page);

  const startZoom = spotStartZoom(spot);

  if (startZoom !== null) await page.evaluate(jumpTo, [spot.centre, startZoom]);

  const { sample, timedOut } = await settledSample(page);

  if (!sample || timedOut) return [zoomFailedRecord(spot, sceneId, ZOOM_BASELINE, "never settled")];

  requests.take();

  await page.evaluate(startFrameRecording, [FLASH_GRID_COLS, FLASH_GRID_ROWS, MAX_CAPTURE_FRAMES]);
  await wheelZoom(page, direction);
  await page.evaluate(waitForIdle, VIEW_TIMEOUT_MS);

  const capture = await page.evaluate(stopFrameRecording);
  const requestCount = requests.take();
  const framesDir = path.resolve(options.frames);
  fs.mkdirSync(framesDir, { recursive: true });

  const index = capture.frames.map((frame, position) => {
    const file = frameFileName(position, frame.zoom, frame.timestampMs);
    const encoded = frame.png.split(",")[1] ?? "";
    fs.writeFileSync(path.join(framesDir, file), Buffer.from(encoded, "base64"));

    return {
      file,
      index: position,
      zoom: Number(frame.zoom.toFixed(2)),
      timestampMs: Math.round(frame.timestampMs),
      tilesLoaded: frame.tilesLoaded,
      zooming: frame.zooming,
      captureMs: Math.round(frame.captureMs),
      layers: frame.layers,
      sources: frame.sources,
    };
  });
  fs.writeFileSync(path.join(framesDir, "index.json"), `${JSON.stringify(index, null, 2)}\n`);

  const records = captureBandRecords(spot, sceneId, sample.zoom, capture.frames, requestCount);

  for (const flash of detectFlashes(capture.frames.map((frame) => frame.grid))) {
    records.push({
      mode: "zoom-flash",
      spot: spot.name,
      scene: sceneId,
      variant: ZOOM_BASELINE,
      direction,
      index: flash.index,
      file: index[flash.index].file,
      zoom: index[flash.index].zoom,
      grid_diff_previous: flash.diffPrevious,
      grid_diff_next: flash.diffNext,
    });
  }

  return records;
}

/**
 * Scrolls the wheel over the map centre in short bursts, so each burst eases the zoom across
 * an integer level and the pauses let tiles replace before the next burst.
 */
async function wheelZoom(page, direction) {
  const startZoom = await page.evaluate(() => window.__map.getZoom());
  const sign = direction === "out" ? 1 : -1;

  await page.mouse.move(VIEWPORT_PX.width / 2, VIEWPORT_PX.height / 2);

  for (let burst = 0; burst < WHEEL_MAX_BURSTS; burst += 1) {
    for (let notch = 0; notch < WHEEL_NOTCHES_PER_BURST; notch += 1) {
      await page.mouse.wheel(0, sign * WHEEL_NOTCH_PX);
      await page.waitForTimeout(WHEEL_NOTCH_GAP_MS);
    }

    await page.waitForTimeout(WHEEL_BURST_PAUSE_MS);

    const zoom = await page.evaluate(() => window.__map.getZoom());

    if (Math.abs(zoom - startZoom) >= WHEEL_LEVELS) return;
  }
}

/** Builds one baseline band record per band from a single capture sweep. */
function captureBandRecords(spot, sceneId, fittedZoom, frames, requestCount) {
  const summary = summarizeZoomSweep({ frames, longtasks: [], fittedZoom });
  const records = [];

  for (const [band, stats] of Object.entries(summary)) {
    records.push(
      zoomBandRecord({
        spot: spot.name,
        scene: sceneId,
        variant: ZOOM_BASELINE,
        band,
        stats,
        deltas: {},
        requests: requestCount,
        repeats: 1,
      }),
    );
  }

  return records;
}

/**
 * Names a captured frame from its position, zoom, and page-relative timestamp.
 * The zoom keeps its decimals because integer names would collide across steps.
 */
export function frameFileName(position, zoom, timestampMs) {
  const padded = String(position).padStart(4, "0");

  return `frame-${padded}-z${zoom.toFixed(2)}-t${Math.round(timestampMs)}.png`;
}

/** Counts the requests of each sweep so tile churn shows next to frame times. */
function trackRequests(page) {
  const urls = [];
  const handler = (request) => {
    try {
      urls.push(request.url());
    } catch {
      // A stubbed request without a URL must not break the sweep.
    }
  };

  try {
    page.on("request", handler);
  } catch {
    // Fake pages in tests may not observe requests.
  }

  return {
    take: () => urls.splice(0).length,
    stop: () => {
      try {
        page.off("request", handler);
      } catch {
        // Fake pages in tests may not observe requests.
      }
    },
  };
}

function medianCounts(requestCounts, repeats) {
  if (!requestCounts.length) return { requests: null, repeats };

  const sorted = [...requestCounts].sort((first, second) => first - second);
  const middle = Math.floor(sorted.length / 2);
  const requests =
    sorted.length % 2 === 1
      ? sorted[middle]
      : Number(((sorted[middle - 1] + sorted[middle]) / 2).toFixed(2));

  return { requests, repeats };
}

/** Opens a scene with the variant's link differences, keeping the same bundle. */
async function openZoomScene(page, appUrl, sceneId, spot, variant) {
  await page.goto(zoomSceneUrl(appUrl, sceneId, spot, variant));
  await page.waitForFunction((layerId) => window.__map?.getLayer(layerId), OUTLINE_LAYER_ID, {
    timeout: SCENE_READY_TIMEOUT_MS,
  });
}

/** Builds the scene link of a zoom variant, differing from the baseline only as named. */
export function zoomSceneUrl(appUrl, sceneId, spot, variant) {
  let query = allocationQuery(spot);

  if (variant === "no-terrain") query = withOff(query, "terrain");
  if (variant === "colour-swap") query = withSwappedColour(query, spot);
  if (variant === "pixel-ratio-2") query += "&pixelRatio=2";
  if (variant === "freeze-off") query += "&freezeLabels=0";
  if (variant === "fast-class-on") query += "&fastClass=1";
  if (variant === "fast-hatch-on") query += "&fastHatch=1";
  if (variant === "bake-on") query += "&bake=1";
  if (variant === "max-pixel-ratio-1") query += "&maxPixelRatio=1";
  if (variant === "contour-max-11") query += "&contourMaxZoom=11";

  return `${appUrl}/?scene=${sceneId}${query}`;
}

function withOff(query, unit) {
  const found = /&off=([^&]*)/.exec(query);
  if (!found) return `${query}&off=${unit}`;

  const units = new Set([...found[1].split(",").filter(Boolean), unit]);

  return query.replace(/&off=[^&]*/, `&off=${[...units].join(",")}`);
}

function withSwappedColour(query, spot) {
  // A blend already switches its halves off, which would also switch the swap off.
  const cleaned = query.replace(/&off=[^&]*/, "");
  const swapped = swappedZoomColour(spot);

  if (/&as=[^&]*:colour/.test(cleaned)) {
    return cleaned.replace(/&as=[^&]*:colour/, `&as=${swapped}:colour`);
  }

  return `${cleaned}&as=${swapped}:colour`;
}

/** Swaps the colour owner between temperature and geology, which every zoom scene holds. */
export function swappedZoomColour(spot) {
  if (effectiveColour(spot) === "era5land_temperature") return "geology";

  return "era5land_temperature";
}

/** Applies the in-page half of a zoom variant after the scene finishes loading. */
async function setupZoomVariant(page, variant) {
  if (variant === "labels-on") await ensureMapDetails(page, true);
  if (variant === "mask-hidden") await hideMask(page);
}

async function ensureMapDetails(page, shown) {
  const toggle = page.getByRole("switch", { name: MAP_DETAILS_SWITCH, exact: true });
  if ((await toggle.count()) !== 1) throw new Error("Map details switch not found");
  if ((await toggle.isChecked()) === shown) return;

  if (shown) await toggle.check();
  else await toggle.uncheck();

  await page.evaluate(nextFrame);
}

async function hideMask(page) {
  await page.evaluate(
    ([maskId, fadeId]) => {
      const map = window.__map;

      for (const id of [maskId, fadeId]) {
        if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", "none");
      }

      if (typeof map.getFilter !== "function" || typeof map.setFilter !== "function") return;

      let layers = [];

      try {
        layers = (map.getStyle?.()?.layers ?? []).map((layer) => layer.id);
      } catch {
        return;
      }

      for (const id of layers) {
        let filter;

        try {
          filter = map.getFilter(id);
        } catch {
          continue;
        }

        const lifted = liftClipFilter(filter);

        if (lifted !== filter) {
          try {
            map.setFilter(id, lifted ?? null);
          } catch {
            // A layer without a filter setter must not block the rest.
          }
        }
      }

      function liftClipFilter(filter) {
        if (!Array.isArray(filter)) return filter;
        if (isClipKeep(filter)) return null;
        if (filter[0] !== "all") return filter;

        const kept = filter.slice(1).filter((part) => !isClipKeep(part));
        if (kept.length === filter.length - 1) return filter;
        if (kept.length === 0) return null;
        if (kept.length === 1) return kept[0];

        return ["all", ...kept];
      }
      function isClipKeep(part) {
        return (
          Array.isArray(part)
          && part.length === 2
          && part[0] === "!"
          && Array.isArray(part[1])
          && part[1][0] === "within"
        );
      }
    },
    [MASK_LAYER_ID, FADE_LAYER_ID],
  );
}

/**
 * Removes the scene clip from a basemap filter, returning the filter to use instead.
 * Returns the same value when no clip is present, so callers can skip the write.
 */
export function withoutClipFilter(filter) {
  if (!Array.isArray(filter)) return filter;
  if (isClipKeepFilter(filter)) return null;
  if (filter[0] !== "all") return filter;

  const kept = filter.slice(1).filter((part) => !isClipKeepFilter(part));
  if (kept.length === filter.length - 1) return filter;
  if (kept.length === 0) return null;
  if (kept.length === 1) return kept[0];

  return ["all", ...kept];
}

function isClipKeepFilter(part) {
  return (
    Array.isArray(part)
    && part.length === 2
    && part[0] === "!"
    && Array.isArray(part[1])
    && part[1][0] === "within"
  );
}

/** Merges variant medians into band records with deltas against the baseline. */
function zoomVariantRecords(spot, sceneId, medians, counts) {
  const records = [];
  const baseline = medians[ZOOM_BASELINE] ?? {};

  for (const variant of ZOOM_VARIANTS) {
    const summary = medians[variant];
    const count = counts[variant];

    if (!summary) {
      records.push(count);
      continue;
    }

    const deltas = variant === ZOOM_BASELINE ? {} : deltaZoomBands(baseline, summary);

    for (const [band, stats] of Object.entries(summary)) {
      records.push(
        zoomBandRecord({
          spot: spot.name,
          scene: sceneId,
          variant,
          band,
          stats,
          deltas: deltas[band],
          requests: count.requests,
          repeats: count.repeats,
        }),
      );
    }
  }

  return records;
}

function zoomFailedRecord(spot, sceneId, variant, reason) {
  return {
    mode: "zoom",
    spot: spot.name,
    scene: sceneId,
    variant,
    band: "all",
    repeats: 0,
    requests_during_sweep: null,
    frames: 0,
    frame_ms_p50: null,
    frame_ms_p95: null,
    timed_out: true,
    error: reason,
  };
}

/** Repeats default to three and stay configurable for a quicker smoke run. */
function zoomRepeats() {
  const repeats = Number(process.env.SOE_ZOOM_REPEATS ?? ZOOM_REPEATS_FALLBACK);

  return repeats >= 1 ? Math.floor(repeats) : ZOOM_REPEATS_FALLBACK;
}

async function trialLandcover(context, appUrl, spot, sceneId, options) {
  const records = [];

  for (const renderer of ["gpu", "image"]) {
    const isolated = await newContext(context.browser());

    try {
      await installCache(isolated, HTTP_CACHE_DIR);
      await isolated.addInitScript((mode) => {
        localStorage.setItem("soe.debug.gpu", mode === "image" ? "off" : "on");
        localStorage.removeItem("soe.edges.v1");
      }, renderer);

      records.push(...(await trialPage(isolated, appUrl, spot, sceneId, { ...options, renderer })));
    } finally {
      await isolated.close();
    }
  }

  return records;
}

/** Waits for the scene entry and the UI slide-in to end, so hit tests see the resting layout. */
function waitForSceneUi(page) {
  // The app keeps scene-flying after a landed entry, so the entering class marks the end instead.
  return page.waitForFunction(
    () =>
      document.body.classList.contains("scene-mode")
      && !document.body.classList.contains("scene-entering")
      && !document.body.classList.contains("scene-ui-sliding"),
    null,
    { timeout: VIEW_TIMEOUT_MS },
  );
}

/** Hit-tests every layout control at each viewport with the editor closed and open. */
export async function trialLayout(context, appUrl, spot, sceneId, options, system = {}) {
  const browser = context.browser();
  const records = [];

  for (const viewport of layoutViewports()) {
    records.push(
      ...(await layoutViewport(browser, appUrl, spot, sceneId, viewport, options, system)),
    );
  }

  return records;
}

export async function layoutViewport(
  browser,
  appUrl,
  spot,
  sceneId,
  viewport,
  options = {},
  system = {},
) {
  const {
    isolateViewport: isolate = (owner, size) => newContext(owner, size),
    warmViewport: warm = (isolated) => installCache(isolated, HTTP_CACHE_DIR),
    watchViewport: watch = (page) => watchPage(page),
    loadViewport: load = (page) => openScene(page, appUrl, sceneId, spot),
    settleViewport: settle = (page) => settledSample(page).then(() => waitForSceneUi(page)),
    openEditor: edit = (page) => openLayoutEditor(page),
  } = system;
  const isolated = await isolate(browser, viewport);

  try {
    await warm(isolated);

    const page = await isolated.newPage();
    const watcher = await watch(page);

    try {
      await load(page);
      await settle(page);

      const closed = await layoutState(page, viewport, "closed");
      await layoutScreenshot(page, spot, viewport, "closed", options);

      let charts = [];

      try {
        charts = await chartWorkflowState(page, viewport, system, options, spot);
      } catch {
        charts = [chartOpeningRecord(viewport, "workflow")];
      }

      // The shortest viewport opens tall and resizes down, modelling open-then-resize.
      if (viewport.openHeight !== undefined) {
        await page.setViewportSize({ width: viewport.width, height: viewport.openHeight });
      }

      try {
        await edit(page);
      } catch (error) {
        const reason = error.message.split("\n")[0];
        console.error(`layout ${viewportLabel(viewport)} editor failed to open: ${reason}`);
        return [...closed, ...charts, editorOpeningRecord(viewport)];
      }

      if (viewport.openHeight !== undefined) {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
      }

      const open = await layoutState(page, viewport, "open");
      await layoutScreenshot(page, spot, viewport, "open", options);

      return [...closed, ...charts, ...open];
    } catch (error) {
      throw await layoutSetupError(page, watcher, viewport, error);
    } finally {
      await page.close();
    }
  } finally {
    await isolated.close();
  }
}

async function layoutSetupError(page, watcher, viewport, error) {
  const state = await viewportState(page);
  const reason = error.message.split("\n")[0];
  const lines = [
    `layout ${viewportLabel(viewport)} failed to open: ${reason}`,
    `requests ${JSON.stringify(watcher.failures)}`,
    `console ${JSON.stringify(watcher.messages)}`,
    `state ${JSON.stringify(state)}`,
  ];
  const enriched = new Error(lines.join("\n"));
  enriched.cause = error;

  return enriched;
}

async function viewportState(page) {
  try {
    return await page.evaluate(readViewportState, BODY_TEXT_CHARS);
  } catch {
    return null;
  }
}

function readViewportState(limit) {
  return {
    hasMap: Boolean(window.__map),
    maskReady: window.__trialMaskReady ?? null,
    layersReady: window.__trialLayersReady ?? null,
    mapErrors: window.__trialErrors ?? [],
    bodyText: document.body?.innerText?.slice(0, limit) ?? null,
  };
}

async function layoutState(page, viewport, editor) {
  const records = [];

  for (const control of LAYOUT_CONTROLS) {
    records.push(await hitTestControl(page, viewport, editor, control));
  }

  records.push(...(await hitTestAttribution(page, viewport, editor)));
  records.push(...(await layoutPageChecks(page, viewport, editor)));

  return records;
}

/**
 * Opens the Charts gallery, creates a draft, and checks its controls and labels.
 * Each missing step keeps the records it already collected, so a failure reads
 * as one failed check rather than a thrown setup error.
 */
export async function chartWorkflowState(page, viewport, system = {}, options = {}, spot = null) {
  const {
    openGallery: open = openChartsGallery,
    openDraft: draft = openChartDraft,
    closeDialog: close = closeChartsWorkflow,
  } = system;

  try {
    await open(page);
  } catch {
    return [chartOpeningRecord(viewport, "gallery")];
  }

  await layoutScreenshot(page, spot, viewport, "charts-gallery", options);

  const records = await chartControlState(page, viewport, CHART_GALLERY_CONTROLS);
  records.push(...(await chartGalleryBoundsState(page, viewport)));

  try {
    await draft(page);
  } catch {
    records.push(chartOpeningRecord(viewport, "editor"));

    return records;
  }

  records.push(...(await chartControlState(page, viewport, CHART_EDITOR_CONTROLS)));
  records.push(...(await chartBoundsState(page, viewport)));
  await layoutScreenshot(page, spot, viewport, "chart-editor", options);

  try {
    await close(page);
  } catch {
    records.push(chartOpeningRecord(viewport, "close"));
  }

  return records;
}

// Screenshots stay inside each state because closing the dialog would lose the footer.
async function layoutScreenshot(page, spot, viewport, state, options) {
  if (!options?.screens || !spot) return;

  const file = `${slug(spot.name)}-${slug(viewportLabel(viewport))}-${state}.png`;
  await page.screenshot({ path: path.join(options.out, file) });
}

// The docked Charts tab selects the panel before Expand opens it full view.
export async function openChartsGallery(page) {
  await page.getByRole("button", { name: "Charts" }).first().click();
  await page.getByRole("button", { name: "Expand to full view" }).first().click();
  await page.locator(".chart-gallery").first().waitFor();
}

// A new draft keeps the workflow non-destructive because nothing is saved.
export async function openChartDraft(page) {
  await page.getByRole("button", { name: "+ New chart" }).first().click();
  await page.locator(".chart-editor").first().waitFor();
}

// Closing returns the page to the map so the later editor checks start clean.
export async function closeChartsWorkflow(page) {
  await page.getByRole("button", { name: "✕ Back to scene" }).first().click();
}

async function chartControlState(page, viewport, controls) {
  const records = [];
  for (const control of controls) {
    records.push(await hitTestControl(page, viewport, "charts", control));
  }

  return records;
}

export async function chartBoundsState(page, viewport) {
  const rendered = await page.evaluate(chartEditorSvg);
  const ticks = await page.evaluate(chartTickBounds);
  const references = await page.evaluate(chartReferenceBounds);
  const attribution = await page.evaluate(chartAttributionVisible);
  const overflow = await page.evaluate(chartEditorOverflow);

  return [
    layoutRecord({
      viewport,
      editor: "charts",
      role: "page",
      name: CHART_RENDERED_CHECK,
      present: rendered,
      pass: rendered,
      hit: null,
    }),
    layoutRecord({
      viewport,
      editor: "charts",
      role: "page",
      name: CHART_TICK_BOUNDS_CHECK,
      present: ticks.present,
      pass: ticks.present && ticks.pass,
      hit: null,
    }),
    layoutRecord({
      viewport,
      editor: "charts",
      role: "page",
      name: CHART_REFERENCE_BOUNDS_CHECK,
      present: references.present,
      pass: references.present && references.pass,
      hit: null,
    }),
    layoutRecord({
      viewport,
      editor: "charts",
      role: "page",
      name: CHART_ATTRIBUTION_CHECK,
      present: attribution,
      pass: attribution,
      hit: null,
    }),
    layoutRecord({
      viewport,
      editor: "charts",
      role: "page",
      name: CHART_OVERFLOW_CHECK,
      present: overflow !== null,
      pass: overflow ?? false,
      hit: null,
    }),
  ];
}

export async function chartGalleryBoundsState(page, viewport) {
  const ticks = await page.evaluate(chartGalleryTickBounds);
  const references = await page.evaluate(chartGalleryReferenceBounds);
  const bars = await page.evaluate(chartGalleryBarBounds);
  const tickRecord = layoutRecord({
    viewport,
    editor: "charts",
    role: "page",
    name: CHART_GALLERY_TICK_BOUNDS_CHECK,
    present: ticks.present,
    pass: ticks.present && ticks.pass,
    hit: null,
  });
  tickRecord.detail = ticks.detail ?? null;

  return [
    tickRecord,
    layoutRecord({
      viewport,
      editor: "charts",
      role: "page",
      name: CHART_GALLERY_REFERENCE_BOUNDS_CHECK,
      present: references.present,
      pass: references.present && references.pass,
      hit: null,
    }),
    layoutRecord({
      viewport,
      editor: "charts",
      role: "page",
      name: CHART_GALLERY_BAR_BOUNDS_CHECK,
      present: bars.present,
      pass: bars.present && bars.pass,
      hit: null,
    }),
  ];
}

export function chartEditorSvg() {
  return Boolean(document.querySelector("#scene-full .chart-editor svg"));
}

// Outer-svg checks let axis collisions pass, so ticks need their own regions.
export function chartTickBounds() {
  const tolerance = 1;
  const svg = document.querySelector("#scene-full .chart-editor svg");
  if (!svg) return { present: false, pass: false };

  const svgBox = svg.getBoundingClientRect();
  const frame = document.querySelector("#scene-full .chart-editor .chart-plot-frame");
  if (!frame) return { present: false, pass: false };

  const frameBox = frame.getBoundingClientRect();
  const plotLeft = frameBox.left;
  const plotRight = frameBox.right;
  const plotTop = frameBox.top;
  const plotBottom = frameBox.bottom;
  const plotBox = { left: plotLeft, right: plotRight, top: plotTop, bottom: plotBottom };

  const lines = [...document.querySelectorAll("#scene-full .chart-editor .chart-grid line")];
  if (lines.length === 0) return { present: false, pass: false };

  const axes = [...document.querySelectorAll("#scene-full .chart-axes text")];
  let yTitle = null;
  let xTitle = null;

  for (const axis of axes) {
    if (axis.classList && axis.classList.contains("chart-offset")) continue;

    const transform = axis.getAttribute("transform") || "";
    if (transform.indexOf("rotate") !== -1) yTitle = axis.getBoundingClientRect();
    else xTitle = axis.getBoundingClientRect();
  }

  const disclosureEls = [...document.querySelectorAll("#scene-full .chart-editor .chart-offset")];
  const disclosures = disclosureEls.map((entry) => entry.getBoundingClientRect());
  const yTicks = [...document.querySelectorAll("#scene-full .chart-editor .chart-y-ticks text")];
  const xTicks = [...document.querySelectorAll("#scene-full .chart-editor .chart-x-ticks text")];
  const references = [
    ...document.querySelectorAll(
      "#scene-full .chart-editor .chart-references text,"
        + " #scene-full .chart-editor .chart-endpoints text",
    ),
  ];

  if (yTicks.length === 0 || xTicks.length === 0) return { present: false, pass: false };

  function insideSvg(rect) {
    return (
      rect.left >= svgBox.left - tolerance
      && rect.right <= svgBox.right + tolerance
      && rect.top >= svgBox.top - tolerance
      && rect.bottom <= svgBox.bottom + tolerance
    );
  }
  function overlaps(first, second) {
    return (
      first.left < second.right - tolerance
      && second.left < first.right - tolerance
      && first.top < second.bottom - tolerance
      && second.top < first.bottom - tolerance
    );
  }

  const titles = [yTitle, xTitle, ...disclosures].filter(Boolean);

  for (const rect of titles) {
    if (!insideSvg(rect)) return { present: true, pass: false };
  }

  const yBoxes = yTicks.map((tick) => tick.getBoundingClientRect());
  const xBoxes = xTicks.map((tick) => tick.getBoundingClientRect());
  const referenceBoxes = references.map((text) => text.getBoundingClientRect());

  for (const rect of yBoxes) {
    if (!insideSvg(rect)) return { present: true, pass: false };
    if (rect.right > plotLeft + tolerance) return { present: true, pass: false };
    if (yTitle && overlaps(rect, yTitle)) return { present: true, pass: false };
    if (xTitle && overlaps(rect, xTitle)) return { present: true, pass: false };

    for (const disclosure of disclosures) {
      if (overlaps(rect, disclosure)) return { present: true, pass: false };
    }

    if (overlaps(rect, plotBox)) return { present: true, pass: false };

    for (const other of referenceBoxes) {
      if (overlaps(rect, other)) return { present: true, pass: false };
    }
  }

  for (let first = 0; first < yBoxes.length; first += 1) {
    for (let second = first + 1; second < yBoxes.length; second += 1) {
      if (overlaps(yBoxes[first], yBoxes[second])) return { present: true, pass: false };
    }
  }

  for (const rect of xBoxes) {
    if (!insideSvg(rect)) return { present: true, pass: false };
    if (rect.top < plotBottom - tolerance) return { present: true, pass: false };
    if (xTitle && overlaps(rect, xTitle)) return { present: true, pass: false };
    if (yTitle && overlaps(rect, yTitle)) return { present: true, pass: false };

    for (const disclosure of disclosures) {
      if (overlaps(rect, disclosure)) return { present: true, pass: false };
    }

    if (overlaps(rect, plotBox)) return { present: true, pass: false };

    for (const other of referenceBoxes) {
      if (overlaps(rect, other)) return { present: true, pass: false };
    }
  }

  for (let first = 0; first < xBoxes.length; first += 1) {
    for (let second = first + 1; second < xBoxes.length; second += 1) {
      if (overlaps(xBoxes[first], xBoxes[second])) return { present: true, pass: false };
    }
  }

  return { present: true, pass: true };
}

// Outer-svg checks let overlapping annotations pass, so references need their own frame.
export function chartReferenceBounds() {
  const tolerance = 1;
  const svg = document.querySelector("#scene-full .chart-editor svg");
  if (!svg) return { present: false, pass: false };

  const svgBox = svg.getBoundingClientRect();
  const frame = document.querySelector("#scene-full .chart-editor .chart-plot-frame");
  if (!frame) return { present: false, pass: false };

  const frameBox = frame.getBoundingClientRect();
  const plotLeft = frameBox.left;
  const plotRight = frameBox.right;
  const plotBottom = frameBox.bottom;
  const lines = [...document.querySelectorAll("#scene-full .chart-editor .chart-grid line")];
  if (lines.length === 0) return { present: false, pass: false };

  const axes = [...document.querySelectorAll("#scene-full .chart-axes text")];
  let yTitle = null;
  let xTitle = null;

  for (const axis of axes) {
    if (axis.classList && axis.classList.contains("chart-offset")) continue;

    const transform = axis.getAttribute("transform") || "";
    if (transform.indexOf("rotate") !== -1) yTitle = axis.getBoundingClientRect();
    else xTitle = axis.getBoundingClientRect();
  }

  const disclosureEls = [...document.querySelectorAll("#scene-full .chart-editor .chart-offset")];
  const disclosures = disclosureEls.map((entry) => entry.getBoundingClientRect());
  const texts = [
    ...document.querySelectorAll(
      "#scene-full .chart-editor .chart-references text,"
        + " #scene-full .chart-editor .chart-endpoints text",
    ),
  ];
  if (texts.length === 0) return { present: false, pass: false };

  const yTicks = [...document.querySelectorAll("#scene-full .chart-editor .chart-y-ticks text")];
  const xTicks = [...document.querySelectorAll("#scene-full .chart-editor .chart-x-ticks text")];
  function insideSvg(rect) {
    return (
      rect.left >= svgBox.left - tolerance
      && rect.right <= svgBox.right + tolerance
      && rect.top >= svgBox.top - tolerance
      && rect.bottom <= svgBox.bottom + tolerance
    );
  }
  function overlaps(first, second) {
    return (
      first.left < second.right - tolerance
      && second.left < first.right - tolerance
      && first.top < second.bottom - tolerance
      && second.top < first.bottom - tolerance
    );
  }

  const titles = [yTitle, xTitle, ...disclosures].filter(Boolean);

  for (const rect of titles) {
    if (!insideSvg(rect)) return { present: true, pass: false };
  }

  const yBoxes = yTicks.map((tick) => tick.getBoundingClientRect());
  const xBoxes = xTicks.map((tick) => tick.getBoundingClientRect());
  const rects = texts.map((text) => text.getBoundingClientRect());

  for (const rect of rects) {
    if (!insideSvg(rect)) return { present: true, pass: false };
    if (rect.left < plotLeft - tolerance) return { present: true, pass: false };
    if (rect.right > plotRight + tolerance) return { present: true, pass: false };
    if (rect.bottom > plotBottom + tolerance) return { present: true, pass: false };
    if (yTitle && overlaps(rect, yTitle)) return { present: true, pass: false };
    if (xTitle && overlaps(rect, xTitle)) return { present: true, pass: false };

    for (const disclosure of disclosures) {
      if (overlaps(rect, disclosure)) return { present: true, pass: false };
    }

    for (const other of yBoxes) {
      if (overlaps(rect, other)) return { present: true, pass: false };
    }

    for (const other of xBoxes) {
      if (overlaps(rect, other)) return { present: true, pass: false };
    }
  }

  for (let first = 0; first < rects.length; first += 1) {
    for (let second = first + 1; second < rects.length; second += 1) {
      if (overlaps(rects[first], rects[second])) return { present: true, pass: false };
    }
  }

  return { present: true, pass: true };
}

// Gallery cards use the same regions as the editor, so each card must pass on its own.
export function chartGalleryTickBounds() {
  const tolerance = 1;
  const expected = [
    "chirps_monthly:time_series",
    "era5land_temperature:time_series",
    "terrain:distribution",
  ];
  const knownUnavailable = [
    "No rainfall accumulation",
    "No temperature series",
    "No elevation distribution",
  ];
  const cards = [...document.querySelectorAll("#scene-full .chart-gallery .gallery-card")];
  const byId = new Map(cards.map((card) => [card.getAttribute("data-chart-id"), card]));

  for (const id of expected) {
    if (!byId.has(id)) return fail(id, "missing-card", null, null);
  }

  const unavailable = [
    ...document.querySelectorAll("#scene-full .chart-gallery .chart-unavailable"),
  ];

  for (const tile of unavailable) {
    const heading = tile.querySelector("h4");
    const title = heading ? heading.textContent : "";
    if (knownUnavailable.indexOf(title) === -1) {
      return fail("gallery", "unknown-unavailable", null, null);
    }
  }

  function insideSvg(rect, svgBox) {
    return (
      rect.left >= svgBox.left - tolerance
      && rect.right <= svgBox.right + tolerance
      && rect.top >= svgBox.top - tolerance
      && rect.bottom <= svgBox.bottom + tolerance
    );
  }
  function overlaps(first, second) {
    return (
      first.left < second.right - tolerance
      && second.left < first.right - tolerance
      && first.top < second.bottom - tolerance
      && second.top < first.bottom - tolerance
    );
  }
  // DOM rects do not survive JSON, so the record keeps plain coordinates instead.
  function boxOf(rect) {
    if (!rect) return null;

    return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
  }
  // A failing tick names its card and predicate so the record shows the rectangle.
  function fail(card, predicate, rect, peer) {
    return {
      present: true,
      pass: false,
      detail: { card, predicate, rect: boxOf(rect), peer: boxOf(peer) },
    };
  }

  for (const id of expected) {
    const card = byId.get(id);
    const svg = card.querySelector("svg");
    if (!svg) return fail(id, "missing-svg", null, null);

    const svgBox = svg.getBoundingClientRect();
    const frame = card.querySelector(".chart-plot-frame");
    if (!frame) return fail(id, "missing-frame", null, svgBox);

    const frameBox = frame.getBoundingClientRect();
    const plotBox = {
      left: frameBox.left,
      right: frameBox.right,
      top: frameBox.top,
      bottom: frameBox.bottom,
    };
    const lines = [...card.querySelectorAll(".chart-grid line")];
    if (lines.length === 0) return fail(id, "missing-grid", null, svgBox);

    const axes = [...card.querySelectorAll(".chart-axes text")];
    let yTitle = null;
    const xTitles = [];

    for (const axis of axes) {
      if (axis.classList && axis.classList.contains("chart-offset")) continue;

      const transform = axis.getAttribute("transform") || "";
      const rect = axis.getBoundingClientRect();

      if (transform.indexOf("rotate") !== -1) yTitle = rect;
      else xTitles.push(rect);
    }

    const disclosureEls = [...card.querySelectorAll(".chart-offset")];
    const disclosures = disclosureEls.map((entry) => entry.getBoundingClientRect());
    const yTicks = [...card.querySelectorAll(".chart-y-ticks text")];
    const xTicks = [...card.querySelectorAll(".chart-x-ticks text")];
    const references = [...card.querySelectorAll(".chart-references text, .chart-endpoints text")];

    if (yTicks.length === 0 || xTicks.length === 0) {
      return fail(id, "missing-ticks", null, svgBox);
    }

    if (yTitle && !insideSvg(yTitle, svgBox)) {
      return fail(id, "y-title-outside-svg", yTitle, svgBox);
    }

    for (const title of xTitles) {
      if (!insideSvg(title, svgBox)) return fail(id, "x-title-outside-svg", title, svgBox);
    }

    for (const disclosure of disclosures) {
      if (!insideSvg(disclosure, svgBox)) {
        return fail(id, "disclosure-outside-svg", disclosure, svgBox);
      }
    }

    const yBoxes = yTicks.map((tick) => tick.getBoundingClientRect());
    const xBoxes = xTicks.map((tick) => tick.getBoundingClientRect());
    const referenceBoxes = references.map((text) => text.getBoundingClientRect());

    for (const rect of yBoxes) {
      if (!insideSvg(rect, svgBox)) return fail(id, "y-tick-outside-svg", rect, svgBox);
      if (rect.right > frameBox.left + tolerance) {
        return fail(id, "y-tick-enters-plot", rect, frameBox);
      }

      if (yTitle && overlaps(rect, yTitle)) {
        return fail(id, "y-tick-overlaps-y-title", rect, yTitle);
      }

      for (const title of xTitles) {
        if (overlaps(rect, title)) return fail(id, "y-tick-overlaps-x-title", rect, title);
      }

      for (const disclosure of disclosures) {
        if (overlaps(rect, disclosure)) {
          return fail(id, "y-tick-overlaps-disclosure", rect, disclosure);
        }
      }

      if (overlaps(rect, plotBox)) return fail(id, "y-tick-overlaps-plot", rect, plotBox);

      for (const other of referenceBoxes) {
        if (overlaps(rect, other)) return fail(id, "y-tick-overlaps-reference", rect, other);
      }
    }

    for (let first = 0; first < yBoxes.length; first += 1) {
      for (let second = first + 1; second < yBoxes.length; second += 1) {
        if (overlaps(yBoxes[first], yBoxes[second])) {
          return fail(id, "y-tick-overlap", yBoxes[first], yBoxes[second]);
        }
      }
    }

    for (const rect of xBoxes) {
      if (!insideSvg(rect, svgBox)) return fail(id, "x-tick-outside-svg", rect, svgBox);
      if (rect.top < frameBox.bottom - tolerance) {
        return fail(id, "x-tick-enters-plot", rect, frameBox);
      }

      for (const title of xTitles) {
        if (overlaps(rect, title)) return fail(id, "x-tick-overlaps-x-title", rect, title);
      }

      if (yTitle && overlaps(rect, yTitle)) {
        return fail(id, "x-tick-overlaps-y-title", rect, yTitle);
      }

      for (const disclosure of disclosures) {
        if (overlaps(rect, disclosure)) {
          return fail(id, "x-tick-overlaps-disclosure", rect, disclosure);
        }
      }

      if (overlaps(rect, plotBox)) return fail(id, "x-tick-overlaps-plot", rect, plotBox);

      for (const other of referenceBoxes) {
        if (overlaps(rect, other)) return fail(id, "x-tick-overlaps-reference", rect, other);
      }
    }

    for (let first = 0; first < xBoxes.length; first += 1) {
      for (let second = first + 1; second < xBoxes.length; second += 1) {
        if (overlaps(xBoxes[first], xBoxes[second])) {
          return fail(id, "x-tick-overlap", xBoxes[first], xBoxes[second]);
        }
      }
    }
  }

  return { present: true, pass: true, detail: null };
}

export function chartGalleryReferenceBounds() {
  const tolerance = 1;
  const expected = [
    "chirps_monthly:time_series",
    "era5land_temperature:time_series",
    "terrain:distribution",
  ];
  const referenceCards = ["terrain:distribution"];
  const knownUnavailable = [
    "No rainfall accumulation",
    "No temperature series",
    "No elevation distribution",
  ];

  const cards = [...document.querySelectorAll("#scene-full .chart-gallery .gallery-card")];
  const byId = new Map(cards.map((card) => [card.getAttribute("data-chart-id"), card]));

  for (const id of expected) {
    if (!byId.has(id)) return { present: true, pass: false };
  }

  const unavailable = [
    ...document.querySelectorAll("#scene-full .chart-gallery .chart-unavailable"),
  ];

  for (const tile of unavailable) {
    const heading = tile.querySelector("h4");
    const title = heading ? heading.textContent : "";
    if (knownUnavailable.indexOf(title) === -1) return { present: true, pass: false };
  }

  function insideSvg(rect, svgBox) {
    return (
      rect.left >= svgBox.left - tolerance
      && rect.right <= svgBox.right + tolerance
      && rect.top >= svgBox.top - tolerance
      && rect.bottom <= svgBox.bottom + tolerance
    );
  }
  function overlaps(first, second) {
    return (
      first.left < second.right - tolerance
      && second.left < first.right - tolerance
      && first.top < second.bottom - tolerance
      && second.top < first.bottom - tolerance
    );
  }

  for (const id of expected) {
    const card = byId.get(id);
    const svg = card.querySelector("svg");
    if (!svg) return { present: true, pass: false };

    const svgBox = svg.getBoundingClientRect();
    const frame = card.querySelector(".chart-plot-frame");
    if (!frame) return { present: true, pass: false };

    const frameBox = frame.getBoundingClientRect();
    const lines = [...card.querySelectorAll(".chart-grid line")];
    if (lines.length === 0) return { present: true, pass: false };

    const axes = [...card.querySelectorAll(".chart-axes text")];
    let yTitle = null;
    let xTitle = null;

    for (const axis of axes) {
      if (axis.classList && axis.classList.contains("chart-offset")) continue;

      const transform = axis.getAttribute("transform") || "";
      if (transform.indexOf("rotate") !== -1) yTitle = axis.getBoundingClientRect();
      else xTitle = axis.getBoundingClientRect();
    }

    const disclosureEls = [...card.querySelectorAll(".chart-offset")];
    const disclosures = disclosureEls.map((entry) => entry.getBoundingClientRect());
    const yTicks = [...card.querySelectorAll(".chart-y-ticks text")];
    const xTicks = [...card.querySelectorAll(".chart-x-ticks text")];
    if (yTicks.length === 0 || xTicks.length === 0) return { present: true, pass: false };

    const titles = [yTitle, xTitle, ...disclosures].filter(Boolean);

    for (const rect of titles) {
      if (!insideSvg(rect, svgBox)) return { present: true, pass: false };
    }

    if (referenceCards.indexOf(id) === -1) continue;

    const texts = [...card.querySelectorAll(".chart-references text, .chart-endpoints text")];
    if (texts.length === 0) return { present: true, pass: false };

    const yBoxes = yTicks.map((tick) => tick.getBoundingClientRect());
    const xBoxes = xTicks.map((tick) => tick.getBoundingClientRect());
    const rects = texts.map((text) => text.getBoundingClientRect());

    for (const rect of rects) {
      if (!insideSvg(rect, svgBox)) return { present: true, pass: false };
      if (rect.left < frameBox.left - tolerance) return { present: true, pass: false };
      if (rect.right > frameBox.right + tolerance) return { present: true, pass: false };
      if (rect.bottom > frameBox.bottom + tolerance) return { present: true, pass: false };
      if (yTitle && overlaps(rect, yTitle)) return { present: true, pass: false };
      if (xTitle && overlaps(rect, xTitle)) return { present: true, pass: false };

      for (const disclosure of disclosures) {
        if (overlaps(rect, disclosure)) return { present: true, pass: false };
      }

      for (const other of yBoxes) {
        if (overlaps(rect, other)) return { present: true, pass: false };
      }

      for (const other of xBoxes) {
        if (overlaps(rect, other)) return { present: true, pass: false };
      }
    }

    for (let first = 0; first < rects.length; first += 1) {
      for (let second = first + 1; second < rects.length; second += 1) {
        if (overlaps(rects[first], rects[second])) return { present: true, pass: false };
      }
    }
  }

  return { present: true, pass: true };
}

export function chartGalleryBarBounds() {
  const tolerance = 1;
  const expected = [
    "chirps_monthly:time_series",
    "era5land_temperature:time_series",
    "terrain:distribution",
  ];
  const barCards = ["chirps_monthly:time_series"];
  const knownUnavailable = [
    "No rainfall accumulation",
    "No temperature series",
    "No elevation distribution",
  ];

  const cards = [...document.querySelectorAll("#scene-full .chart-gallery .gallery-card")];
  const byId = new Map(cards.map((card) => [card.getAttribute("data-chart-id"), card]));

  for (const id of expected) {
    if (!byId.has(id)) return { present: true, pass: false };
  }

  const unavailable = [
    ...document.querySelectorAll("#scene-full .chart-gallery .chart-unavailable"),
  ];

  for (const tile of unavailable) {
    const heading = tile.querySelector("h4");
    const title = heading ? heading.textContent : "";
    if (knownUnavailable.indexOf(title) === -1) return { present: true, pass: false };
  }

  function overlaps(first, second) {
    return (
      first.left < second.right - tolerance
      && second.left < first.right - tolerance
      && first.top < second.bottom - tolerance
      && second.top < first.bottom - tolerance
    );
  }

  for (const id of expected) {
    const card = byId.get(id);
    const svg = card.querySelector("svg");
    if (!svg) return { present: true, pass: false };

    const frame = card.querySelector(".chart-plot-frame");
    if (!frame) return { present: true, pass: false };

    const frameBox = frame.getBoundingClientRect();
    const yTicks = [...card.querySelectorAll(".chart-y-ticks text")];
    const xTicks = [...card.querySelectorAll(".chart-x-ticks text")];
    if (yTicks.length === 0 || xTicks.length === 0) return { present: true, pass: false };
    if (barCards.indexOf(id) === -1) continue;

    const bars = [...card.querySelectorAll(".chart-bars rect")];
    if (bars.length === 0) return { present: true, pass: false };

    const yBoxes = yTicks.map((tick) => tick.getBoundingClientRect());
    const barBoxes = bars.map((bar) => bar.getBoundingClientRect());

    for (const box of barBoxes) {
      if (box.left < frameBox.left - tolerance) return { present: true, pass: false };
      if (box.right > frameBox.right + tolerance) return { present: true, pass: false };
      if (box.top < frameBox.top - tolerance) return { present: true, pass: false };
      if (box.bottom > frameBox.bottom + tolerance) return { present: true, pass: false };

      for (const other of yBoxes) {
        if (overlaps(box, other)) return { present: true, pass: false };
      }
    }

    for (let first = 0; first < barBoxes.length; first += 1) {
      for (let second = first + 1; second < barBoxes.length; second += 1) {
        if (overlaps(barBoxes[first], barBoxes[second])) {
          return { present: true, pass: false };
        }
      }
    }
  }

  return { present: true, pass: true };
}

// The editor attribution rides in the footer, so it must stay visible beside Save.
export function chartAttributionVisible() {
  const tolerance = 1;
  const note = document.querySelector("#scene-full .chart-editor .editor-attribution");
  if (!note) return false;

  const style = window.getComputedStyle(note);
  if (style.display === "none") return false;
  if (style.visibility === "hidden" || style.visibility === "collapse") return false;
  if (Number(style.opacity) === 0) return false;

  if (
    typeof note.checkVisibility === "function"
    && !note.checkVisibility({ visibilityProperty: true })
  ) {
    return false;
  }

  const main = document.querySelector("#scene-full main");
  if (!main) return false;

  const mainBox = main.getBoundingClientRect();
  const visible = {
    left: Math.max(mainBox.left, 0),
    right: Math.min(mainBox.right, window.innerWidth),
    top: Math.max(mainBox.top, 0),
    bottom: Math.min(mainBox.bottom, window.innerHeight),
  };
  if (!(visible.right > visible.left && visible.bottom > visible.top)) return false;

  function collectNodes(root) {
    const nodes = [];
    const stack = [root];

    while (stack.length > 0) {
      const current = stack.pop();
      if (!current) continue;

      if (current.nodeType === 3) nodes.push(current);
      else if (current.childNodes) {
        for (let index = current.childNodes.length - 1; index >= 0; index -= 1) {
          stack.push(current.childNodes[index]);
        }
      }
    }

    return nodes;
  }
  function fragmentsFor(textNode) {
    try {
      const range = document.createRange();
      range.selectNodeContents(textNode);

      const rects = range.getClientRects();

      return [...rects];
    } catch {
      return [];
    }
  }
  function representativePoints(rect) {
    const inset = 1;
    const middleX = rect.left + rect.width / 2;
    const middleY = rect.top + rect.height / 2;
    const left = Math.min(Math.max(rect.left + inset, rect.left), rect.right);
    const right = Math.max(Math.min(rect.right - inset, rect.right), rect.left);
    const top = Math.min(Math.max(rect.top + inset, rect.top), rect.bottom);
    const bottom = Math.max(Math.min(rect.bottom - inset, rect.bottom), rect.top);

    return [
      [middleX, middleY],
      [left, top],
      [right, top],
      [left, bottom],
      [right, bottom],
    ];
  }

  const textNodes = collectNodes(note).filter((node) => (node.textContent ?? "").trim() !== "");
  let fragments = [];

  for (const textNode of textNodes) {
    fragments = fragments.concat(fragmentsFor(textNode));
  }

  if (fragments.length === 0) {
    try {
      fragments = [...note.getClientRects()];
    } catch {
      return false;
    }
  }

  if (fragments.length === 0) return false;

  for (const fragment of fragments) {
    if (!(fragment.width > 0 && fragment.height > 0)) return false;
    if (fragment.left < visible.left - tolerance) return false;
    if (fragment.right > visible.right + tolerance) return false;
    if (fragment.top < visible.top - tolerance) return false;
    if (fragment.bottom > visible.bottom + tolerance) return false;

    for (const point of representativePoints(fragment)) {
      const hit = document.elementFromPoint(point[0], point[1]);
      if (!hit) return false;
      if (!note.contains(hit)) return false;
    }
  }

  return true;
}

// The wrapped footer keeps Save and attribution on one page without sideways scroll.
export function chartEditorOverflow() {
  const main = document.querySelector("#scene-full main");
  if (!main) return null;

  return main.scrollWidth <= main.clientWidth + 1;
}

export async function hitTestControl(page, viewport, editor, control) {
  const target = controlLocator(page, control).first();
  const required = requiredInState(control, editor);

  if ((await target.count()) === 0) return absentRecord(viewport, editor, control, required);

  if (control.scroll) await target.evaluate(scrollCentre, control.scroll);

  const box = await target.boundingBox();
  if (!box) return absentRecord(viewport, editor, control, required);

  if (control.samples !== undefined) return sampleHitTest(target, viewport, editor, control, box);

  const { pass, hit } = await target.evaluate(containsPoint, [centreOf(box), HIT_TEXT_CHARS]);

  return layoutRecord({
    viewport,
    editor,
    role: control.role,
    name: controlDisplay(control),
    present: true,
    pass,
    hit,
  });
}

// One covered endpoint fails the control even while its center stays clickable.
async function sampleHitTest(target, viewport, editor, control, box) {
  const name = controlDisplay(control);

  for (const point of spreadPoints(box, control.samples)) {
    const { pass, hit } = await target.evaluate(containsPoint, [point, HIT_TEXT_CHARS]);
    if (!pass) {
      return layoutRecord({ viewport, editor, role: control.role, name, present: true, pass, hit });
    }
  }

  const { hit } = await target.evaluate(containsPoint, [centreOf(box), HIT_TEXT_CHARS]);

  return layoutRecord({
    viewport,
    editor,
    role: control.role,
    name,
    present: true,
    pass: true,
    hit,
  });
}

export async function hitTestAttribution(page, viewport, editor) {
  const links = page.locator(`${ATTRIBUTION_SCOPE} a`);
  const count = await links.count();
  if (count === 0) {
    return [
      layoutRecord({
        viewport,
        editor,
        role: "link",
        name: "attribution",
        present: false,
        pass: false,
        hit: null,
      }),
    ];
  }

  const records = [];

  for (let index = 0; index < count; index += 1) {
    records.push(await hitTestLink(viewport, editor, links.nth(index)));
  }

  return records;
}

async function hitTestLink(viewport, editor, link) {
  const box = await link.boundingBox();
  const name = ((await link.textContent()) ?? "").trim().replace(/\s+/g, " ");

  if (!box) {
    return layoutRecord({
      viewport,
      editor,
      role: "link",
      name,
      present: false,
      pass: false,
      hit: null,
    });
  }

  // Probe the first rendered line, because a wrapped link leaves its box center empty.
  const firstLine = await link.evaluate(firstLineCentre);
  const { pass, hit } = await link.evaluate(containsPoint, [
    firstLine ?? centreOf(box),
    HIT_TEXT_CHARS,
  ]);

  return layoutRecord({ viewport, editor, role: "link", name, present: true, pass, hit });
}

function firstLineCentre(link) {
  const first = link.getClientRects()[0];
  if (!first) return null;

  return [first.x + first.width / 2, first.y + first.height / 2];
}

export async function layoutPageChecks(page, viewport, editor) {
  const overflow = await page.evaluate(hasHorizontalOverflow);
  const attribution = await page.evaluate(seesAttribution, ATTRIBUTION_SCOPE);
  const scale = await page.evaluate(scaleInsideViewport, SCALE_SCOPE);

  return [
    layoutRecord({
      viewport,
      editor,
      role: "page",
      name: "no horizontal overflow",
      present: true,
      pass: !overflow,
      hit: null,
    }),
    layoutRecord({
      viewport,
      editor,
      role: "page",
      name: "attribution visible",
      present: true,
      pass: attribution,
      hit: null,
    }),
    layoutRecord({
      viewport,
      editor,
      role: "page",
      name: "scale inside viewport",
      present: scale !== null,
      pass: scale ?? false,
      hit: null,
    }),
  ];
}

function controlLocator(page, control) {
  const scope = control.scope ? page.locator(control.scope) : page;
  if (control.name === "") return scope.getByRole(control.role);

  return scope.getByRole(control.role, { name: control.name });
}

function centreOf(box) {
  return [box.x + box.width / 2, box.y + box.height / 2];
}

// Scrolling only the owning container preserves fixed-region collision checks.
function scrollCentre(control, selector) {
  let container = control.closest(selector);

  // An in-flow editor does not scroll itself, so the scroll goes to the cards instead.
  while (container && container.scrollHeight <= container.clientHeight) {
    const parent = container.parentElement;
    container = parent === document.documentElement ? null : parent;
  }

  if (!container) {
    control.scrollIntoView({ block: "center" });

    return;
  }

  const outer = container.getBoundingClientRect();
  const inner = control.getBoundingClientRect();
  const middle = inner.top + inner.height / 2 - outer.top;
  container.scrollTop += middle - container.clientHeight / 2;
}

function absentRecord(viewport, editor, control, required) {
  return layoutRecord({
    viewport,
    editor,
    role: control.role,
    name: controlDisplay(control),
    present: false,
    pass: required ? false : null,
    hit: null,
  });
}

// The closed editor cannot supply open-state records, so the opening itself is the failed check.
function editorOpeningRecord(viewport) {
  return layoutRecord({
    viewport,
    editor: "open",
    role: "page",
    name: "editor opens",
    present: false,
    pass: false,
    hit: null,
  });
}

// Rainfall configures Units and Reset, so its editor stands in for every editor.
export async function openLayoutEditor(page) {
  await controlLocator(page, LAYOUT_EDITOR).first().click();
  await page.getByRole("button", { name: "Close" }).first().waitFor();
}

async function trialPage(context, appUrl, spot, sceneId, options) {
  const page = await context.newPage();
  const watcher = watchPage(page);

  try {
    await openScene(page, appUrl, sceneId, spot);

    const records = [];

    for (const [index, zoom] of spot.zooms.entries()) {
      const { record, hasFailed } = await trialView(page, watcher, spot, sceneId, zoom, {
        ...options,
        checkContext: spot.landcover && index === 0 && options.renderer === "gpu",
      });
      records.push(record);
      // A failed entry never recovers, so every later zoom would only wait out its timeout.
      if (hasFailed) break;
    }

    return records;
  } catch (error) {
    const mapErrors = await page.evaluate(() => window.__trialErrors ?? []).catch(() => []);
    return [failedRecord(spot, sceneId, error, watcher, mapErrors)];
  } finally {
    await page.close();
  }
}

// MapLibre errors are collected from the moment the map is created, so early failures count too.
function exposeMap() {
  window.__trialErrors = [];
  window.__trialMaskReady = false;
  window.__trialLayersReady = false;
  window.__trialFlightLanded = false;
  window.__trialGlErrors = [];

  const getError = WebGL2RenderingContext.prototype.getError;
  WebGL2RenderingContext.prototype.getError = function () {
    const error = getError.call(this);
    if (error !== this.NO_ERROR) window.__trialGlErrors.push(error);

    return error;
  };

  let map;
  Object.defineProperty(window, "__map", {
    configurable: true,
    get: () => map,
    set: (created) => {
      map = created;
      map.on("error", (event) => window.__trialErrors.push(String(event.error?.message ?? event)));
    },
  });
}

function watchPage(page) {
  const watcher = { failures: [], messages: [] };
  page.on("response", (response) => {
    if (response.status() < 400) return;

    const url = response.url();
    watcher.failures.push({ kind: classifyFailure(url), url, status: response.status() });
  });

  page.on("console", (message) => {
    const ignored = /Failed to load resource/.test(message.text());
    if (["error", "warning"].includes(message.type()) && !ignored) {
      watcher.messages.push(`${message.type()}: ${message.text()}`);
    }
  });

  // Transport failures never produce a response, so the network reason is kept instead.
  page.on("requestfailed", (request) => {
    const url = request.url();
    watcher.failures.push({ kind: classifyFailure(url), url, error: requestError(request) });
  });

  page.on("pageerror", (error) => watcher.messages.push(`pageerror: ${error.message}`));

  return watcher;
}

function requestError(request) {
  return request.failure()?.errorText ?? "unknown";
}

// The link carries the supported allocation, because the removed colour= never chose an owner.
async function openScene(page, appUrl, sceneId, spot) {
  await page.goto(`${appUrl}/?scene=${sceneId}${allocationQuery(spot)}`);
  await page.waitForFunction((layerId) => window.__map?.getLayer(layerId), OUTLINE_LAYER_ID, {
    timeout: SCENE_READY_TIMEOUT_MS,
  });

  for (const entry of spot.enable) await enableOption(page, entry);
}

// A layer id owns the map's colour through as, while the blend also switches its halves off.
function allocationQuery(spot) {
  const colour = effectiveColour(spot);
  if (colour === null) return "";
  if (colour !== BLEND_UNIT) return `&as=${colour}:colour`;

  const halves = BLEND_HALVES.filter((half) => (spot.layers ?? []).includes(half));
  if (halves.length === 0) return `&as=${BLEND_UNIT}:colour`;

  return `&as=${BLEND_UNIT}:colour&off=${halves.join(",")}`;
}

// Land-cover spots leave Temperature owning colour by default, so they request esa_worldcover.
function effectiveColour(spot) {
  return spot.colour ?? (spot.landcover ? LANDCOVER_COLOUR : null);
}

// Options now live in each layer's editor, so enabling opens that editor first.
async function enableOption(page, entry) {
  const target = typeof entry === "string" ? { option: entry } : entry;
  if (target.layer) {
    await checkEditorOption(page, target.layer, target.option);
    return;
  }

  await checkFirstOption(page, target.option);
}

async function checkEditorOption(page, layer, option) {
  await page.getByRole("button", { name: editButtonName(layer) }).click();

  const menu = page.getByRole("complementary", { name: `Edit ${layer}`, exact: true });
  await menu.getByRole("checkbox", { name: option, exact: true }).check();
  await menu.getByRole("button", { name: "Close", exact: true }).click();
}

async function checkFirstOption(page, option) {
  const edits = page.getByRole("button", { name: /^Edit / });
  const count = await edits.count();

  for (let index = 0; index < count; index += 1) {
    await edits.nth(index).click();

    const menu = page.getByRole("complementary", { name: /^Edit / });
    const box = menu.getByRole("checkbox", { name: option, exact: true });

    if ((await box.count()) > 0) {
      await box.check();
      await menu.getByRole("button", { name: "Close", exact: true }).click();
      return;
    }

    await menu.getByRole("button", { name: "Close", exact: true }).click();
  }

  throw new Error(`no checkbox labelled "${option}"`);
}

function editButtonName(layer) {
  return new RegExp(`^Edit ${escapeRegExp(layer)}(?: ·|$)`);
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Scene entry needs the mask and layers ready as well as the flight landed.
export function isEntryReady() {
  return (
    window.__trialMaskReady === true
    && window.__trialLayersReady === true
    && window.__trialFlightLanded === true
    && window.__map != null
    && window.__map.isMoving() === false
  );
}

export async function waitForEntry(page) {
  await page.waitForFunction(isEntryReady, null, { timeout: VIEW_TIMEOUT_MS });
}

// The sampled zoom must equal an explicit request, or the view measured the fitted scene.
export function sampledZoomMismatch(sample, zoom) {
  if (zoom === "fitted" || !sample) return null;
  if (Math.abs(sample.zoom - zoom) <= SAMPLED_ZOOM_TOLERANCE) return null;

  return `sampled zoom ${sample.zoom} is not the requested ${zoom}`;
}

async function trialView(page, watcher, spot, sceneId, zoom, options) {
  let timedOut = false;
  let hasFailed = false;
  let sample = null;

  try {
    // The entry flight lands on the fitted view, so it would overwrite an early jump.
    await waitForEntry(page);

    if (zoom !== "fitted") await page.evaluate(jumpTo, [spot.centre, zoom]);

    ({ sample, timedOut } = await settledSample(page));

    const zoomFailure = sampledZoomMismatch(sample, zoom);

    if (zoomFailure !== null) {
      watcher.messages.push(zoomFailure);
      timedOut = true;
    }

    const ownerFailure = ownerMismatch(spot, sample);

    if (ownerFailure !== null) {
      watcher.messages.push(ownerFailure);
      timedOut = true;
    }

    if (spot.landcover && sample) {
      await landcoverScreens(page, spot, zoom, options);

      const frameDeltas = await page.evaluate(panFrames, [PAN_DURATION_MS, PAN_DISTANCE_PX]);
      const displayChecks = await checkDisplay(page, options.renderer);
      const contextRestored = options.checkContext ? await checkContextRestore(page) : null;
      const diagnostics = await page.evaluate(() => {
        window.__map.getCanvas().getContext("webgl2").getError();
        return {
          glErrors: [...window.__trialGlErrors],
          landcoverRenderer: document.body.dataset.landcoverRenderer,
        };
      });
      sample = { ...sample, ...diagnostics, frameDeltas, displayChecks, contextRestored };

      const failures = displayFailures(displayChecks, options.renderer);

      if (failures.length > 0) timedOut = true;

      watcher.messages.push(...failures);
    }

    if (spot.colour && sample) {
      const marksFrameDeltas = await page.evaluate(panFrames, [PAN_DURATION_MS, PAN_DISTANCE_PX]);
      sample = { ...sample, marksFrameDeltas };
    }
  } catch (error) {
    watcher.messages.push(`view failed: ${error.message.split("\n")[0]}`);

    const status = await panelStatus(page);

    if (status) watcher.messages.push(`build panel: ${status}`);

    timedOut = true;
    hasFailed = true;
  }

  const mapErrors = await page.evaluate(() => window.__trialErrors.splice(0));
  const record = viewRecord({
    spot: spot.name,
    scene: sceneId,
    zoom,
    sample: sample && { ...sample, legend: contourLegend(sample.cardText) },
    failures: watcher.failures.splice(0),
    messages: [...watcher.messages.splice(0), ...mapErrors],
    timedOut,
  });

  if (options.screens && !spot.landcover) {
    const file = `${slug(spot.name)}-${slug(zoomLabel(zoom))}.png`;
    await page.screenshot({ path: path.join(options.out, file) });
  }

  return { record, hasFailed };
}

// The panel holds the real entry error, while the view only reports that it was cancelled.
async function panelStatus(page) {
  try {
    const text = await page.locator("#panel .status").first().textContent({ timeout: 1000 });
    return text?.trim() ?? "";
  } catch {
    return "";
  }
}

// The sampled owner must equal the requested one, or the view measured the wrong layer.
function ownerMismatch(spot, sample) {
  const wanted = effectiveColour(spot);
  if (wanted === null || !sample) return null;
  if (sample.colourOwner === wanted) return null;

  return `colour owner ${sample.colourOwner ?? "none"} is not the requested ${wanted}`;
}

// False repaint readings fail the record, because a hidden layer repaints nothing.
export function displayFailures(checks, renderer) {
  const failures = [];

  if (!checks.visibility) failures.push("land cover visibility check did not repaint");
  if (!checks.palette_repaints) failures.push("land cover palette check did not repaint");
  if (renderer === "gpu" && (!checks.edges_available || !checks.edges_repaint)) {
    failures.push("land cover edges check did not repaint");
  }

  if (renderer === "image" && !checks.fallback_note) {
    failures.push("land cover image fallback note is missing");
  }

  return failures;
}

async function landcoverScreens(page, spot, zoom, options) {
  if (!options.screens) return;

  const prefix = `${slug(spot.name)}-${slug(zoomLabel(zoom))}`;
  await page.screenshot({ path: path.join(options.out, `${prefix}-${options.renderer}.png`) });

  if (options.renderer !== "gpu") return;

  await page.getByRole("button", { name: LANDCOVER_EDIT_BUTTON }).click();

  const smoothing = page.getByRole("slider", { name: "Smoothing", exact: true });

  if (await smoothing.count()) {
    await smoothing.fill("0");
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page.evaluate(nextFrame);
    await page.screenshot({ path: path.join(options.out, `${prefix}-gpu-smoothing-0.png`) });

    await page.getByRole("button", { name: LANDCOVER_EDIT_BUTTON }).click();
    await smoothing.fill("0.25");
  }

  await page.getByRole("button", { name: "Close", exact: true }).click();
}

async function checkDisplay(page, renderer) {
  const card = page.locator("section.card").filter({ hasText: LANDCOVER_CARD_TEXT });
  const master = card.getByRole("switch", { name: LANDCOVER_SHOW_SWITCH });
  const before = await page.evaluate(frameHash);
  await master.uncheck();

  const hidden = await page.evaluate(frameHash);
  await master.check();

  const shown = await page.evaluate(frameHash);
  await page.getByRole("button", { name: LANDCOVER_EDIT_BUTTON }).click();

  const menu = page.getByRole("complementary", { name: LANDCOVER_EDIT_MENU });
  const original = await menu.locator(".palette-choice input[type=radio]:checked").inputValue();
  await menu.getByRole("radio", { name: "ESA", exact: false }).check();

  const recoloured = await page.evaluate(frameHash);
  await menu.locator(`.palette-choice input[type=radio][value="${original}"]`).check();

  const smoothing = menu.getByRole("slider", { name: "Smoothing", exact: true });
  const hasEdges = (await smoothing.count()) > 0;
  let edgesRepaint = null;

  if (hasEdges) {
    await smoothing.fill("0.6");
    await menu.getByRole("slider", { name: "Softness", exact: true }).fill("1");
    await menu.getByRole("checkbox", { name: "Faint outline" }).check();

    edgesRepaint = (await page.evaluate(frameHash)) !== shown;

    await smoothing.fill("0.25");
    await menu.getByRole("slider", { name: "Softness", exact: true }).fill("0");
    await menu.getByRole("checkbox", { name: "Faint outline" }).uncheck();
  }

  const fallbackNote = await menu
    .getByText("Edge options need WebGL drawing.", { exact: true })
    .count();
  await menu.getByRole("button", { name: "Close", exact: true }).click();

  return {
    visibility: hidden !== before && shown !== hidden,
    palette_repaints: recoloured !== shown,
    edges_available: hasEdges,
    edges_repaint: edgesRepaint,
    fallback_note: renderer === "image" ? fallbackNote === 1 && !hasEdges : null,
  };
}

async function checkContextRestore(page) {
  const before = await page.evaluate(frameHash);
  const supported = await page.evaluate(restoreContext);
  if (!supported) return "unsupported";

  await settledSample(page);

  const after = await page.evaluate(frameHash);
  const mounted = await page.evaluate(
    () =>
      document.body.dataset.landcoverRenderer === "gpu"
      && Boolean(window.__map.getLayer("esa_worldcover-classes")),
  );

  return mounted && before === after;
}

async function settledSample(page) {
  const deadline = Date.now() + VIEW_TIMEOUT_MS;
  await page.waitForFunction(
    () => window.__trialMaskReady === true && window.__trialLayersReady === true,
    null,
    { timeout: VIEW_TIMEOUT_MS },
  );

  let previous = null;

  while (Date.now() < deadline) {
    const idle = await page.evaluate(waitForIdle, deadline - Date.now());
    const patterns = [CONTOUR_LABEL_PATTERN.source];
    const sample = await page.evaluate(takeSample, patterns);
    if (isSettled(previous, sample, idle)) {
      return { sample, timedOut: false };
    }

    previous = sample;
  }

  return { sample: previous, timedOut: true };
}

function failedRecord(spot, sceneId, error, watcher, mapErrors) {
  return viewRecord({
    spot: spot.name,
    scene: sceneId,
    zoom: "fitted",
    sample: null,
    failures: watcher.failures,
    messages: [...watcher.messages, ...mapErrors, `spot failed: ${error.message.split("\n")[0]}`],
    timedOut: true,
  });
}

// Playwright serializes these callbacks, so their dependencies must stay inside each function.

/**
 * Zooms one step per frame from the fitted view upward, recording each frame's
 * rAF delta, the render it triggered, and whether tiles had loaded. Long tasks
 * keep the zoom of the frame they started in, so the trial bins them per band.
 */
function zoomSweep([startZoom, endZoom, stepZoom]) {
  const map = window.__map;
  const center = map.getCenter();
  const frames = [];
  const tasks = [];
  const marks = [];
  let observer = null;

  try {
    observer = new PerformanceObserver((entries) => {
      for (const entry of entries.getEntries()) {
        tasks.push({ startTime: entry.startTime, duration: entry.duration });
      }
    });

    observer.observe({ entryTypes: ["longtask"] });
  } catch {
    observer = null;
  }

  map.jumpTo({ center, zoom: startZoom });
  // jumpTo gestures fire synchronously, so the outer pair keeps the shared hub active.
  map.fire("movestart");

  return new Promise((resolve) => {
    let previous;
    let zoom = startZoom;
    const frame = (now) => {
      const begun = performance.now();
      const delta = previous === undefined ? 0 : now - previous;
      previous = now;
      marks.push({ time: begun, zoom });
      map.once("render", () => {
        frames.push({
          zoom,
          deltaMs: delta,
          renderMs: performance.now() - begun,
          tilesLoaded: map.areTilesLoaded(),
        });
        zoom += stepZoom;

        const done = stepZoom >= 0 ? zoom > endZoom + 1e-9 : zoom < endZoom - 1e-9;

        if (done) {
          try {
            observer?.disconnect();
          } catch {
            // A missing observer leaves the task list as it is.
          }

          map.fire("moveend");
          resolve({ frames, longtasks: tasksWithZoom(tasks, marks) });

          return;
        }

        map.jumpTo({ center, zoom });
        requestAnimationFrame(frame);
      });

      map.triggerRepaint();
    };
    requestAnimationFrame(frame);
  });

  function tasksWithZoom(pending, seen) {
    return pending.map((task) => {
      let at = seen.length ? seen[0].zoom : startZoom;
      for (const mark of seen) {
        if (mark.time > task.startTime) break;
        at = mark.zoom;
      }

      return { zoom: at, durationMs: task.duration };
    });
  }
}

/**
 * Records a PNG and a layer snapshot after every MapLibre render until stopFrameRecording runs.
 * Both read inside the render event, so no frame is skipped and each file pairs with the zoom
 * that produced it. PNG encoding stays in the page because only the bytes cross back to Node.
 */
function startFrameRecording([gridCols, gridRows, maxFrames]) {
  const map = window.__map;
  const frames = [];
  const watchIds = (map.style?._order ?? map.getStyle().layers.map((layer) => layer.id)).filter(
    (id) => id.startsWith("soe-") || map.getLayer(id)?.type === "custom",
  );
  let previous;
  const onRender = () => {
    if (frames.length >= maxFrames) return;

    const now = performance.now();

    frames.push({
      zoom: map.getZoom(),
      deltaMs: previous === undefined ? 0 : now - previous,
      renderMs: 0,
      timestampMs: now,
      tilesLoaded: map.areTilesLoaded(),
      zooming: map.isZooming(),
      png: map.getCanvas().toDataURL("image/png"),
      grid: sampleGrid(map, gridCols, gridRows),
      layers: layerSnapshot(map, watchIds),
      sources: sourceSnapshot(map),
      captureMs: performance.now() - now,
    });
    previous = now;
  };

  map.on("render", onRender);
  window.__trialRecording = {
    stop: () => {
      map.off("render", onRender);

      return frames;
    },
  };

  // One full readback per frame feeds the small grid, so the detector compares bytes cheaply.
  function sampleGrid(target, cols, rows) {
    const canvas = target.getCanvas();
    const gl = canvas.getContext("webgl2");
    const pixels = new Uint8Array(canvas.width * canvas.height * 4);
    gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);

    const grid = [];

    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        const pointX = Math.min(canvas.width - 1, Math.floor(((col + 0.5) * canvas.width) / cols));
        const pointY = Math.min(
          canvas.height - 1,
          Math.floor(((row + 0.5) * canvas.height) / rows),
        );
        const offset = (pointY * canvas.width + pointX) * 4;
        grid.push(pixels[offset], pixels[offset + 1], pixels[offset + 2]);
      }
    }

    return grid;
  }

  // One unfiltered query per frame names every rendered layer, so a missing layer stands out.
  function layerSnapshot(target, watched) {
    let rendered = [];

    try {
      rendered = target.queryRenderedFeatures();
    } catch {
      rendered = [];
    }

    const counts = {};

    for (const feature of rendered) {
      const id = feature?.layer?.id;
      if (id) counts[id] = (counts[id] ?? 0) + 1;
    }

    const layers = {};

    for (const id of watched) {
      let visibility = "visible";

      try {
        visibility = target.getLayoutProperty(id, "visibility") ?? "visible";
      } catch {
        visibility = "unknown";
      }

      layers[id] = {
        type: target.getLayer(id)?.type ?? null,
        visibility,
        inZoomRange: layerInZoomRange(target, id),
        rendered: counts[id] ?? 0,
      };
    }

    return layers;
  }

  // Custom layers draw only inside their zoom range, so a layer can vanish without being hidden.
  function layerInZoomRange(target, id) {
    const layer = target.getLayer(id);
    const zoom = target.getZoom();

    return zoom >= (layer?.minzoom ?? 0) && zoom <= (layer?.maxzoom ?? 24);
  }

  // Tile counts read MapLibre's per-source tile stores, whose name changed across versions.
  function sourceSnapshot(target) {
    let caches = null;

    try {
      caches = target.style?.tileManagers ?? target.style?.sourceCaches ?? null;
    } catch {
      caches = null;
    }

    if (!caches) return null;

    const sources = {};

    for (const [id, cache] of Object.entries(caches)) {
      try {
        const tiles = cache.getIds().map((tileId) => cache.getTileByID(tileId));
        const loadedByZoom = {};

        for (const tile of tiles) {
          if (tile?.state !== "loaded") continue;

          const tileZoom = tile.tileID.overscaledZ;
          loadedByZoom[tileZoom] = (loadedByZoom[tileZoom] ?? 0) + 1;
        }

        sources[id] = {
          renderable: cache.getRenderableIds().length,
          total: tiles.length,
          loaded: Object.values(loadedByZoom).reduce((sum, count) => sum + count, 0),
          loadedByZoom,
        };
      } catch {
        sources[id] = null;
      }
    }

    return sources;
  }
}

/** Ends the recording that startFrameRecording began and returns its frames. */
function stopFrameRecording() {
  return { frames: window.__trialRecording.stop() };
}

function nextFrame() {
  return new Promise((resolve) => {
    window.__map.once("render", () => resolve());
    window.__map.triggerRepaint();
  });
}

function frameHash() {
  const map = window.__map;

  return new Promise((resolve) => {
    map.once("render", () => {
      const canvas = map.getCanvas();
      const gl = canvas.getContext("webgl2");
      const pixels = new Uint8Array(canvas.width * canvas.height * 4);
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);

      let hash = 2166136261;

      for (const byte of pixels) hash = Math.imul(hash ^ byte, 16777619);

      resolve(hash >>> 0);
    });

    map.triggerRepaint();
  });
}

function panFrames([durationMs, distancePx]) {
  const map = window.__map;
  const centre = map.getCenter();
  const start = map.project(centre);
  const end = map.unproject([start.x + distancePx, start.y]);
  const longitudeSpan = end.lng - centre.lng;
  const deltas = [];

  return new Promise((resolve) => {
    let started;
    let previous;
    const frame = (now) => {
      started ??= now;

      if (previous !== undefined) deltas.push(now - previous);

      previous = now;

      const progress = Math.min(1, (now - started) / durationMs);
      const offset = Math.sin(progress * Math.PI * 2) * longitudeSpan;
      map.setCenter([centre.lng + offset, centre.lat]);

      if (progress < 1) return requestAnimationFrame(frame);

      map.setCenter(centre);
      map.once("render", () => resolve(deltas));
      map.triggerRepaint();
    };
    requestAnimationFrame(frame);
  });
}

function restoreContext() {
  const canvas = window.__map.getCanvas();
  const extension = canvas.getContext("webgl2").getExtension("WEBGL_lose_context");
  if (!extension) return false;

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("context restore timed out")), 10 * 1000);
    canvas.addEventListener(
      "webglcontextlost",
      () => {
        // Restoration must happen in a later task after all lost-context listeners have run.
        setTimeout(() => extension.restoreContext(), 0);
      },
      { once: true },
    );

    canvas.addEventListener(
      "webglcontextrestored",
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      { once: true },
    );

    extension.loseContext();
  });
}

function jumpTo([centre, zoom]) {
  window.__map.jumpTo({ center: centre, zoom });
}

function waitForIdle(timeoutMs) {
  const map = window.__map;

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      map.off("idle", onIdle);
      resolve(false);
    }, timeoutMs);
    const onIdle = () => {
      if (map.isMoving()) return;

      clearTimeout(timer);
      map.off("idle", onIdle);
      resolve(true);
    };
    map.on("idle", onIdle);
    map.triggerRepaint();
  });
}

function takeSample([labelPattern]) {
  const map = window.__map;
  const layers = map.getStyle().layers;
  const idsOf = (type, pattern) => {
    const matching = layers.filter((layer) => layer.type === type);
    return matching.filter((layer) => new RegExp(pattern).test(layer.id)).map((layer) => layer.id);
  };
  const rendered = (ids) => {
    const unique = new Map();
    const features = ids.length ? map.queryRenderedFeatures({ layers: ids }) : [];

    for (const feature of features) {
      const start = feature.geometry.coordinates[0];
      unique.set(JSON.stringify([feature.layer.id, feature.properties, start]), feature);
    }

    return [...unique.values()];
  };
  const toPixels = ({ geometry }) => {
    const isMulti = geometry.type === "MultiLineString";
    const lines = isMulti ? geometry.coordinates : [geometry.coordinates];

    return lines.map((line) =>
      line.map((point) => {
        const pixel = map.project(point);
        return [pixel.x, pixel.y];
      }),
    );
  };

  const labels = rendered(idsOf("symbol", labelPattern));
  const canvas = map.getCanvas();
  const cards = [...document.querySelectorAll("section.card")];

  // The link carries the normalized allocation, so its as entries name the colour owner.
  const search = window.location?.search ?? "";
  // URLSearchParams is missing from the trial's sandbox, so the query is read by hand.
  const queryParam = (name) => {
    const raw = new RegExp(`[?&]${name}=([^&]*)`).exec(search)?.[1] ?? "";
    return decodeValue(raw);
  };
  // The app percent-encodes the query once a charts token is present, so values decode here.
  const decodeValue = (value) => {
    try {
      return decodeURIComponent(value.replace(/\+/g, " "));
    } catch {
      return value;
    }
  };

  const off = new Set(queryParam("off").split(",").filter(Boolean));
  let colourOwner = null;

  for (const entry of queryParam("as").split(",").filter(Boolean)) {
    const [unit, draw] = entry.split(":");
    if (draw === "colour" && !off.has(unit)) colourOwner = unit;
    else if (colourOwner === unit) colourOwner = null;
  }

  return {
    zoom: map.getZoom(),
    centre: [canvas.clientWidth / 2, canvas.clientHeight / 2],
    labelCount: labels.length,
    labelLines: labels.flatMap(toPixels),
    tilesLoaded: map.areTilesLoaded(),
    sceneReady: window.__trialMaskReady === true && window.__trialLayersReady === true,
    cardText: cards.map((card) => card.innerText).join("\n"),
    classLabels: cards.flatMap((card) =>
      [...card.querySelectorAll(".legend-swatch + span")]
        .filter((label) => label.checkVisibility({ visibilityProperty: true }))
        .map((label) => label.innerText.trim()),
    ),
    colourOwner,
    pool: poolRecord(),
  };

  function poolRecord() {
    const stats =
      typeof window.__getDemPoolStats === "function" ? window.__getDemPoolStats() : null;
    if (!stats) return null;

    const timings = window.__gpuMs ?? {};

    return {
      textures: stats.textures,
      textureMB: stats.textureBytes / (1024 * 1024),
      inflight: stats.inflight,
      queued: stats.queueDepth,
      requests: stats.requests,
      decodeMs: stats.meanDecodeMs,
      reliefMs: layerMs(timings, "-relief"),
      contourMs: layerMs(timings, "-contour-lines"),
    };
  }

  function layerMs(timings, suffix) {
    for (const name of Object.keys(timings ?? {})) {
      if (name.endsWith(suffix)) return timings[name];
    }

    return undefined;
  }
}

function containsPoint(control, [point, limit]) {
  const [pointX, pointY] = point;
  const hit = document.elementFromPoint(pointX, pointY);
  if (!hit) return { pass: false, hit: null };

  const text = (hit.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, limit);

  return {
    pass: control.contains(hit),
    hit: { tag: hit.tagName.toLowerCase(), id: hit.id || null, classes: [...hit.classList], text },
  };
}

function hasHorizontalOverflow() {
  return document.documentElement.scrollWidth > window.innerWidth;
}

function seesAttribution(scope) {
  const bar = document.querySelector(scope);
  if (!bar) return false;

  const box = bar.getBoundingClientRect();

  return box.width > 0 && box.height > 0 && box.bottom > 0 && box.top < window.innerHeight;
}

function scaleInsideViewport(scope) {
  const scale = document.querySelector(scope);
  if (!scale) return null;

  const box = scale.getBoundingClientRect();

  return (
    box.x >= 0 && box.y >= 0 && box.right <= window.innerWidth && box.bottom <= window.innerHeight
  );
}
