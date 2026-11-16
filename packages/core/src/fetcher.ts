// The only path to the network for core agents (CLAUDE.md rule 1).
//
// - liveFetcher:      real HTTP via fetch, 10 s timeout, logs each call as a SourceRef.
// - replayFetcher:    reads recorded responses from a fixture directory; a missing key is an error,
//                     never a live call (eval/README.md "Fixture replay").
// - recordingFetcher: wraps another fetcher (live by default) and saves every response it gets.
//
// Fetchers DO throw (FetchError) on timeouts, network errors and missing fixtures. Agents must
// catch and turn that into an AgentResult status + warning; agents themselves never throw.
//
// HTTP error statuses (404, 500, …) are NOT thrown: they are returned with `ok: false` so agents
// can tell "package not found" apart from "upstream down". They are also recorded and replayed.

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SourceRef } from "./contracts.js";

export const DEFAULT_TIMEOUT_MS = 10_000;

export type SourceName = SourceRef["name"];
export type HttpMethod = "GET" | "POST";

export interface FetchRequest {
  url: string;
  method?: HttpMethod;                 // default GET
  headers?: Record<string, string>;    // sent live; never recorded (may carry a token)
  body?: unknown;                      // strings are sent as-is, anything else as JSON
}

export interface FetchResponse {
  url: string;
  status: number;
  ok: boolean;                         // 200–299
  text: string;
  json<T = unknown>(): T;              // throws FetchError("invalid-json")
  source: SourceRef;                   // the SourceRef for this call; agents add it to `sources`
}

export interface Fetcher {
  fetch(req: FetchRequest): Promise<FetchResponse>;
  /** Every call that returned a response (any status), in completion order. */
  readonly sources: readonly SourceRef[];
}

export type FetchErrorKind =
  | "timeout"
  | "network"
  | "unknown-source"
  | "invalid-json"
  | "missing-fixture"
  | "invalid-fixture";

export class FetchError extends Error {
  override readonly name = "FetchError";
  constructor(
    readonly kind: FetchErrorKind,
    message: string,
    readonly url: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

// ---------- Source attribution ----------

const SOURCE_BY_HOST: Record<string, SourceName> = {
  "api.deps.dev": "deps.dev",
  "api.osv.dev": "osv.dev",
  "registry.npmjs.org": "npm-registry",
  "api.npmjs.org": "npm-downloads",
  "api.github.com": "github",
};

/** Maps a request URL to its SourceRef name. Unknown hosts are rejected, not guessed. */
export function sourceNameFor(url: string): SourceName {
  let host: string;
  try {
    host = new URL(url).host;
  } catch (err) {
    throw new FetchError("unknown-source", `Invalid URL: ${url}`, url, { cause: err });
  }
  const name = SOURCE_BY_HOST[host];
  if (!name) throw new FetchError("unknown-source", `No known source for host "${host}"`, url);
  return name;
}

// ---------- Request keys and fixture files ----------

function sha1(text: string): string {
  return createHash("sha1").update(text, "utf8").digest("hex");
}

function serializeBody(body: unknown): string | undefined {
  if (body === undefined) return undefined;
  return typeof body === "string" ? body : JSON.stringify(body);
}

/** Normalized request key: `METHOD url sha1(body)`. A request without a body hashes "". */
export function requestKey(method: HttpMethod, url: string, bodyText: string | undefined): string {
  return `${method} ${url} ${sha1(bodyText ?? "")}`;
}

/** Fixture file name for a key: `<host>_<sha1(key) prefix>.json`. */
export function fixtureFileName(key: string, url: string): string {
  let host = "unknown";
  try {
    host = new URL(url).host;
  } catch {
    // keep "unknown"; sourceNameFor will reject the request anyway
  }
  return `${host.replace(/[^a-zA-Z0-9.-]/g, "_")}_${sha1(key).slice(0, 16)}.json`;
}

/** One recorded upstream response = one JSON file in the fixture directory. */
export interface RecordedResponse {
  key: string;
  method: HttpMethod;
  url: string;
  requestBody: string | null;
  status: number;
  fetchedAt: string;
  /** Parsed response body when it was valid JSON (readable fixtures). */
  body?: unknown;
  /** Raw response text when it was not valid JSON. */
  bodyText?: string;
}

// ---------- Shared helpers ----------

function makeResponse(url: string, status: number, text: string, source: SourceRef): FetchResponse {
  return {
    url,
    status,
    ok: status >= 200 && status < 300,
    text,
    source,
    json<T = unknown>(): T {
      try {
        return JSON.parse(text) as T;
      } catch (err) {
        throw new FetchError("invalid-json", `Response from ${url} is not valid JSON`, url, { cause: err });
      }
    },
  };
}

function lowercaseKeys(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) out[k.toLowerCase()] = v;
  return out;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    return cause instanceof Error ? `${err.message} (${cause.message})` : err.message;
  }
  return String(err);
}

// ---------- liveFetcher ----------

export interface LiveFetcherOptions {
  timeoutMs?: number;                  // default 10 000
  now?: () => Date;                    // clock for SourceRef.fetchedAt
  fetchImpl?: typeof fetch;            // injectable for tests
}

export function liveFetcher(options: LiveFetcherOptions = {}): Fetcher {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? (() => new Date());
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const log: SourceRef[] = [];

  return {
    get sources() {
      return [...log];
    },
    async fetch(req) {
      const method = req.method ?? "GET";
      const name = sourceNameFor(req.url);
      const bodyText = serializeBody(req.body);
      const headers: Record<string, string> = { accept: "application/json", ...lowercaseKeys(req.headers) };
      if (bodyText !== undefined && !("content-type" in headers)) {
        headers["content-type"] = "application/json";
      }

      // The timeout covers both the response headers and reading the body.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let status: number;
      let text: string;
      try {
        const res = await fetchImpl(req.url, {
          method,
          headers,
          body: bodyText,
          signal: controller.signal,
        });
        status = res.status;
        text = await res.text();
      } catch (err) {
        if (controller.signal.aborted) {
          throw new FetchError("timeout", `${method} ${req.url} timed out after ${timeoutMs} ms`, req.url, {
            cause: err,
          });
        }
        throw new FetchError("network", `${method} ${req.url} failed: ${errorMessage(err)}`, req.url, {
          cause: err,
        });
      } finally {
        clearTimeout(timer);
      }

      const source: SourceRef = { name, url: req.url, fetchedAt: now().toISOString() };
      log.push(source);
      return makeResponse(req.url, status, text, source);
    },
  };
}

// ---------- replayFetcher ----------

export function replayFetcher(dir: string): Fetcher {
  const log: SourceRef[] = [];

  return {
    get sources() {
      return [...log];
    },
    async fetch(req) {
      const method = req.method ?? "GET";
      const name = sourceNameFor(req.url);
      const key = requestKey(method, req.url, serializeBody(req.body));
      const file = join(dir, fixtureFileName(key, req.url));

      let raw: string;
      try {
        raw = await readFile(file, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          throw new FetchError("missing-fixture", `No recorded response for "${key}" in ${dir}`, req.url, {
            cause: err,
          });
        }
        throw new FetchError("invalid-fixture", `Cannot read fixture ${file}: ${errorMessage(err)}`, req.url, {
          cause: err,
        });
      }

      let rec: RecordedResponse;
      try {
        rec = JSON.parse(raw) as RecordedResponse;
      } catch (err) {
        throw new FetchError("invalid-fixture", `Fixture ${file} is not valid JSON`, req.url, { cause: err });
      }
      if (rec.key !== key) {
        // Hash-prefix collision or a hand-edited file: treat as missing, never guess.
        throw new FetchError("missing-fixture", `Fixture ${file} holds "${rec.key}", not "${key}"`, req.url);
      }

      const text = "body" in rec ? JSON.stringify(rec.body) : (rec.bodyText ?? "");
      const source: SourceRef = { name, url: req.url, fetchedAt: rec.fetchedAt };
      log.push(source);
      return makeResponse(req.url, rec.status, text, source);
    },
  };
}

// ---------- recordingFetcher ----------

/**
 * Wraps `inner` (live by default) and saves every response, including HTTP errors, to `dir`
 * in the format replayFetcher reads. Request headers are never written (they may hold a token).
 * Network errors and timeouts are not recorded, so replaying such a run fails with missing-fixture.
 */
export function recordingFetcher(dir: string, inner: Fetcher = liveFetcher()): Fetcher {
  let dirReady: Promise<unknown> | undefined;

  return {
    get sources() {
      return inner.sources;
    },
    async fetch(req) {
      const res = await inner.fetch(req);
      const method = req.method ?? "GET";
      const bodyText = serializeBody(req.body);
      const key = requestKey(method, req.url, bodyText);

      const rec: RecordedResponse = {
        key,
        method,
        url: req.url,
        requestBody: bodyText ?? null,
        status: res.status,
        fetchedAt: res.source.fetchedAt,
      };
      try {
        rec.body = JSON.parse(res.text);
      } catch {
        rec.bodyText = res.text;
      }

      dirReady ??= mkdir(dir, { recursive: true });
      await dirReady;
      await writeFile(join(dir, fixtureFileName(key, req.url)), `${JSON.stringify(rec, null, 2)}\n`, "utf8");
      return res;
    },
  };
}
