/** Call the backend API and resolve bundle files from each scene's own URL so hosting can move. */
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
const V1_MANIFEST_FILE = "scene.json";
const MANIFEST_FILE = "scene.v2.json";
const SCENE_ID_CHARS = 20; // Must match ID_CHARS in soe/scene_request.py.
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
 * Loads a scene's manifest. The API still names the older scene.json as the bundle URL, so its
 * sibling manifest is read instead. Hrefs resolve against the manifest URL so the same code works
 * for /scenes/ now and R2 later.
 */
export async function loadScene(bundleUrl: string): Promise<Scene> {
  const base = new URL(bundleUrl, location.href);
  if (base.pathname.endsWith(`/${V1_MANIFEST_FILE}`)) {
    base.pathname = base.pathname.slice(0, -V1_MANIFEST_FILE.length) + MANIFEST_FILE;
  }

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

// Relative URLs only. Bundle files must be read via the scene's bundle_url, not a hard-coded path.
async function request<T>(
  url: string,
  init?: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T> {
  const startedMs = performance.now();
  const phase = phaseForUrl(url);

  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    logFailedRead(url, phase, startedMs, error);
    throw error;
  }

  if (!response.ok) {
    const failure = await apiErrorFrom(response);
    logFailedRead(url, phase, startedMs, failure, failure.status);
    throw failure;
  }

  try {
    return await response.json();
  } catch (error) {
    logFailedRead(url, phase, startedMs, error);
    throw error;
  }
}

// The log names the bundle file so the next failure trace shows which request failed.
function phaseForUrl(url: string) {
  if (url.includes("area.geojson")) return "area.geojson";
  if (url.includes("scene.v2.json")) return "scene.v2.json";
  if (url.includes("scene.json")) return "scene.json";
  return "json";
}

function logFailedRead(
  url: string,
  phase: string,
  startedMs: number,
  error: unknown,
  status?: number,
) {
  const failure = error as Error;
  // Cancellation follows a newer request, so it never counts as a failed read.
  if (failure?.name === "AbortError") return;

  // Missing areas and pending builds are normal answers, so only real server failures warn.
  if (status !== undefined && (status < 500 || status === 503)) return;

  const elapsedMs = Math.round(performance.now() - startedMs);
  const message = `${failure?.name ?? "Error"}: ${failure?.message ?? String(error)}`;
  const timedOut = failure?.name === "TimeoutError";

  if (status === undefined) {
    console.warn("Request failed", {
      url,
      phase,
      elapsedMs,
      error: message,
      ...(timedOut ? { timeout: true } : {}),
    });
    return;
  }

  console.warn("Request failed", {
    url,
    phase,
    elapsedMs,
    error: message,
    status,
    ...(timedOut ? { timeout: true } : {}),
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
