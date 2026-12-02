/** Call the backend API and resolve bundle files from each scene's own URL so hosting can move. */
import { READ_ATTEMPTS, waitBeforeRetry } from "./read-retry";
import type {
  AreaFeature,
  AreaHit,
  Health,
  LayersResponse,
  Scene,
  SceneRequest,
  SceneStatus,
} from "./types";

const SCENE_VERSION = "2.0";
const SCENE_ID_CHARS = 20; // Must match ID_CHARS in soe/piece_ids.py.
const SCENE_ID_PATTERN = new RegExp(`^[0-9a-f]{${SCENE_ID_CHARS}}$`);

const REQUEST_TIMEOUT_MS = 10 * 1000;
/**
 * Build request timeout; huge-country planning takes a while.
 * The backend may also wait up to 15 s on the CHIRPS revision lookup.
 */
export const BUILD_REQUEST_TIMEOUT_MS = 120 * 1000;

/** A failed API response, with its HTTP status and any Retry-After delay. */
export class ApiError extends Error {
  status: number;
  retryAfterSecs?: number; // From the Retry-After header.

  constructor(status: number, message: string, retryAfterSecs?: number) {
    super(message);
    this.status = status;
    this.retryAfterSecs = retryAfterSecs;
  }
}

/** Backend health and version. */
export const getHealth = () => request<Health>("/api/health");

/** The layers the backend can build, with the default selection. */
export const getLayers = () => request<LayersResponse>("/api/layers");

/** One page of the area search, so the list shows 20 hits at a time. */
export const SEARCH_PAGE_SIZE = 20;

/** One page of area search results with the total behind it. */
export interface SearchResponse {
  hits: AreaHit[];
  total: number;
}

/** Named areas matching the query, optionally at one level only, one page at a time. */
export const searchAreas = (query: string, level: string, offset = 0): Promise<SearchResponse> =>
  request<SearchResponse>(searchUrl(query, level, offset));

/** The area search URL; the level is left out when empty and the offset when zero. */
export function searchUrl(query: string, level: string, offset = 0) {
  const parameters = new URLSearchParams({ q: query });
  if (level) parameters.set("level", level);
  parameters.set("limit", String(SEARCH_PAGE_SIZE));
  if (offset) parameters.set("offset", String(offset));
  return `/api/areas/search?${parameters}`;
}

/** Whether text is a scene id, the first SCENE_ID_CHARS hex characters of the backend's hash. */
export const isSceneId = (text: string) => SCENE_ID_PATTERN.test(text);

/** The build status of one scene. */
export const getSceneStatus = (id: string) =>
  request<SceneStatus>(`/api/scenes/${encodeURIComponent(id)}`);

/** One area with its geometry; search hits carry only a bbox, so the outline needs this request. */
export const getArea = (id: string) =>
  request<AreaHit & { geometry: AreaFeature["geometry"] }>(`/api/areas/${encodeURIComponent(id)}`);

/** The area outline (area.geojson) at href. */
export const loadAreaFeature = (href: string) => request<AreaFeature>(href);

/** Submit a scene build request. */
export const postScene = (body: SceneRequest) =>
  request<SceneStatus>(
    "/api/scenes",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
    BUILD_REQUEST_TIMEOUT_MS,
  );

/**
 * Loads a scene's manifest from its bundle URL. Hrefs resolve against the manifest URL so the
 * same code works for local files and external hosting.
 */
export async function loadScene(bundleUrl: string): Promise<Scene> {
  const base = new URL(bundleUrl, location.href);

  const scene = await request<Scene>(base.href);
  if (scene.version !== SCENE_VERSION) {
    throw new Error(
      `This scene was made by an older version (format ${scene.version}); pick the area again.`,
    );
  }

  scene.area.geometry_href = new URL(scene.area.geometry_href, base).href;

  for (const layer of scene.layers) {
    layer.data.href = new URL(layer.data.href, base).href;

    for (const chunk of layer.time?.chunks ?? []) chunk.href = new URL(chunk.href, base).href;

    if (layer.tiles) layer.tiles.url = resolveTileUrl(layer.tiles.url, base);
  }

  return scene;
}

// URL resolution escapes braces, but the protocol needs the original template placeholders.
function resolveTileUrl(template: string, base: URL) {
  return new URL(template, base).href.replace(/%7B([zxy])%7D/gi, "{$1}");
}

// Bundle files resolve through the scene's bundle_url so their hosting can move independently.
async function request<T>(
  url: string,
  init?: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T> {
  const startedMs = performance.now();
  const phase = phaseForUrl(url);
  const attempts = (init?.method ?? "GET") === "GET" ? READ_ATTEMPTS : 1;

  for (let attempt = 1; ; attempt++) {
    const timing: { headersMs?: number } = {};

    try {
      return await requestOnce<T>(url, init, timeoutMs, timing);
    } catch (error) {
      if (attempt >= attempts || !isRetryableReadError(error)) {
        logFailedRead(url, phase, startedMs, error, attempt, timing.headersMs);
        throw error;
      }
    }

    await waitBeforeRetry(attempt, init?.signal);
  }
}

async function requestOnce<T>(
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
  timing: { headersMs?: number },
) {
  const attemptStartedMs = performance.now();
  const controller = new AbortController();
  const callerSignal = init?.signal;
  let timeout = setTimeout(() => controller.abort(timeoutError()), timeoutMs);
  const forwardAbort = () => controller.abort(callerSignal?.reason);

  if (callerSignal?.aborted) controller.abort(callerSignal.reason);
  else callerSignal?.addEventListener("abort", forwardAbort, { once: true });

  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    // Headers arrived, so the body gets its own deadline apart from queueing and headers.
    timing.headersMs = Math.round(performance.now() - attemptStartedMs);
    clearTimeout(timeout);
    timeout = setTimeout(() => controller.abort(timeoutError()), timeoutMs);

    if (!response.ok) throw await apiErrorFrom(response);

    return (await response.json()) as T;
  } finally {
    clearTimeout(timeout);
    callerSignal?.removeEventListener("abort", forwardAbort);
  }
}

function isRetryableReadError(error: unknown) {
  if (error instanceof ApiError) return error.status >= 500 && error.status !== 503;

  // fetch reports transport failures as TypeError, and a stalled request ends in this module's own
  // TimeoutError; other errors will not improve, and a caller's abort is never retried.
  const name = (error as Error)?.name;
  return name === "TypeError" || name === "NetworkError" || name === "TimeoutError";
}

function timeoutError() {
  return new DOMException("The operation timed out.", "TimeoutError");
}

// The log names the bundle file so the next failure trace shows which request failed.
function phaseForUrl(url: string) {
  if (url.includes("area.geojson")) return "area.geojson";
  if (url.includes("scene.json")) return "scene.json";
  return "json";
}

function logFailedRead(
  url: string,
  phase: string,
  startedMs: number,
  error: unknown,
  attempts: number,
  headersMs?: number,
) {
  const failure = error as Error;
  // Cancellation follows a newer request, so it never counts as a failed read.
  if (failure?.name === "AbortError") return;

  const status = failure instanceof ApiError ? failure.status : undefined;
  // Missing areas and pending builds are normal answers, so only real server failures warn.
  if (status !== undefined && (status < 500 || status === 503)) return;

  const elapsedMs = Math.round(performance.now() - startedMs);
  const message = `${failure?.name ?? "Error"}: ${failure?.message ?? String(error)}`;
  const timedOut = failure?.name === "TimeoutError";

  console.warn("Request failed", {
    url,
    phase,
    elapsedMs,
    error: message,
    ...(status === undefined ? {} : { status }),
    attempts,
    ...(timedOut ? { timeout: true } : {}),
    // The headers time names the slow phase, while its absence says the wait stalled first.
    ...(headersMs === undefined ? { headers: "no headers yet" } : { headersMs }),
  });
}

async function apiErrorFrom(response: Response) {
  const body = await response.json().catch(() => null);
  const retryAfterSecs = Number(response.headers.get("Retry-After"));
  const message = errorMessage(body?.detail, response.status);

  return new ApiError(response.status, message, retryAfterSecs || undefined);
}

function errorMessage(detail: unknown, status: number) {
  if (typeof detail === "string") return detail;
  // FastAPI validation errors arrive as a list of problems.
  if (Array.isArray(detail)) return detail.map((problem) => problem.msg).join("; ");
  return `HTTP ${status}`;
}
