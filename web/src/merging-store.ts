/** A Zarr store wrapper that merges the byte ranges of one shard asked for in the same tick. */
import type * as zarr from "zarrita";

import { READ_ATTEMPTS, waitBeforeRetry } from "./read-retry";

const REQUEST_MAX_BYTES = 8 * 1024 * 1024;
const REQUEST_GAP_BYTES = 64 * 1024; // chunks closer than this share one request

/** Every store read and its returned bytes for the dev readout; failures count without bytes. */
export const fetchStats = { requests: 0, bytes: 0 };

type FetchOptions = Parameters<zarr.AsyncReadable["get"]>[1];

/** A caller's byte range of a shard, completed with exactly those bytes. */
interface WantedRange {
  offset: number;
  length: number;
  resolve(bytes: Uint8Array | undefined): void;
  reject(error: unknown): void;
}

interface RangeGroup {
  start: number;
  end: number;
  wanted: WantedRange[];
}

/**
 * Lets the byte ranges asked for one shard in the same tick travel in one covering request, which
 * matters because every request costs a round trip and a bill. Reads that are not byte ranges
 * pass through unchanged. The base URL, when given, is put before a key in the failure log so the
 * log names the piece.
 */
export function mergingStore(
  fetching: zarr.AsyncReadable,
  maxBytes = REQUEST_MAX_BYTES,
  baseUrl = "",
): zarr.AsyncReadable {
  const getRange = fetching.getRange!.bind(fetching);
  const waiting = new Map<string, WantedRange[]>();

  const flush = (key: zarr.AbsolutePath, options: FetchOptions) => {
    const wanted = waiting.get(key)!;
    waiting.delete(key);
    for (const group of groupRanges(wanted, maxBytes)) {
      void fetchGroup(getRange, key, group, options, baseUrl);
    }
  };

  return {
    async get(key, options) {
      const startedMs = performance.now();
      const bytes = await readWithRetries(
        () => fetching.get(key, options),
        options,
        (error, attempts) =>
          logFailedStoreRead(baseUrl + key, "zarr metadata", startedMs, error, attempts),
      );
      noteFetch(bytes?.byteLength ?? 0);
      return bytes;
    },
    getRange(key, range, options) {
      if (!("offset" in range)) return fetchSuffix(getRange, key, range, options, baseUrl);

      return new Promise((resolve, reject) => {
        const wanted = { offset: range.offset, length: range.length, resolve, reject };
        const existing = waiting.get(key);

        if (existing) {
          existing.push(wanted);
          return;
        }

        waiting.set(key, [wanted]);
        setTimeout(() => flush(key, options), 0);
      });
    },
  };
}

/** Joins ranges that touch or nearly touch while a covering request stays under the byte cap. */
function groupRanges(wanted: WantedRange[], maxBytes: number): RangeGroup[] {
  const groups: RangeGroup[] = [];
  const byOffset = [...wanted].sort((first, second) => first.offset - second.offset);

  for (const range of byOffset) {
    const end = range.offset + range.length;
    const group = groups.at(-1);
    const isNear = group !== undefined && range.offset - group.end <= REQUEST_GAP_BYTES;

    if (group && isNear && Math.max(end, group.end) - group.start <= maxBytes) {
      group.end = Math.max(end, group.end);
      group.wanted.push(range);
    } else {
      groups.push({ start: range.offset, end, wanted: [range] });
    }
  }

  return groups;
}

async function fetchGroup(
  getRange: NonNullable<zarr.AsyncReadable["getRange"]>,
  key: zarr.AbsolutePath,
  group: RangeGroup,
  options: FetchOptions,
  baseUrl: string,
) {
  const length = group.end - group.start;
  const startedMs = performance.now();

  try {
    const bytes = await readWithRetries(
      () => getRange(key, { offset: group.start, length }, options),
      options,
      (error, attempts) =>
        logFailedStoreRead(baseUrl + key, "zarr range", startedMs, error, attempts),
    );
    noteFetch(bytes?.byteLength ?? 0);
    for (const range of group.wanted) {
      // A copy keeps the bytes aligned at the start of their own buffer for the codecs.
      const from = range.offset - group.start;
      range.resolve(bytes?.slice(from, from + range.length));
    }
  } catch (error) {
    group.wanted.forEach((range) => range.reject(error));
  }
}

async function fetchSuffix(
  getRange: NonNullable<zarr.AsyncReadable["getRange"]>,
  key: zarr.AbsolutePath,
  range: Extract<zarr.RangeQuery, { suffixLength: number }>,
  options: FetchOptions,
  baseUrl: string,
): Promise<Uint8Array | undefined> {
  const startedMs = performance.now();
  const bytes = await readWithRetries(
    () => getRange(key, range, options),
    options,
    (error, attempts) =>
      logFailedStoreRead(baseUrl + key, "zarr range", startedMs, error, attempts),
  );
  noteFetch(bytes?.byteLength ?? 0);
  return bytes;
}

async function readWithRetries<T>(
  read: () => Promise<T>,
  options: FetchOptions,
  onFailure: (error: unknown, attempts: number) => void,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      noteFailedFetch();
      if (attempt >= READ_ATTEMPTS || !isRetryableReadError(error)) {
        onFailure(error, attempt);
        throw error;
      }
    }

    await waitBeforeRetry(attempt, options?.signal);
  }
}

function isRetryableReadError(error: unknown) {
  const failure = error as Error & { status?: unknown };
  const name = failure?.name;
  if (name === "AbortError" || name === "TimeoutError") return false;

  const status = readStatus(failure);
  if (status !== undefined) return status >= 500 && status !== 503;

  return name === "TypeError" || name === "NetworkError";
}

// FetchStore reports non-404 HTTP failures as a plain Error with the status in its message.
function readStatus(failure: Error & { status?: unknown }) {
  if (typeof failure?.status === "number") return failure.status;

  const match = /^Unexpected response status (\d{3})\b/.exec(failure?.message ?? "");
  return match ? Number(match[1]) : undefined;
}

/** Records one successful read with the bytes it returned. */
export function noteFetch(byteCount: number): void {
  fetchStats.requests += 1;
  fetchStats.bytes += byteCount;
}

/** Records one failed read without crediting bytes. */
export function noteFailedFetch(): void {
  fetchStats.requests += 1;
}

/** Restarts the dev counts for the next scene. */
export function resetFetchStats(): void {
  fetchStats.requests = 0;
  fetchStats.bytes = 0;
}

// Without a base URL the key alone is logged as the failing address.
function logFailedStoreRead(
  key: string,
  phase: string,
  startedMs: number,
  error: unknown,
  attempts: number,
) {
  const failure = error as Error & { status?: unknown };
  // Cancellation follows a newer request, so it never counts as a failed read.
  if (failure?.name === "AbortError") return;

  const elapsedMs = Math.round(performance.now() - startedMs);
  const message = `${failure?.name ?? "Error"}: ${failure?.message ?? String(error)}`;
  const status = readStatus(failure);

  console.warn("Zarr read failed", {
    url: key,
    phase,
    elapsedMs,
    error: message,
    ...(status === undefined ? {} : { status }),
    attempts,
  });
}
