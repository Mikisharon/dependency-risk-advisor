// The only path to the network for core agents (CLAUDE.md rule 1).
//
// - liveFetcher:      real HTTP via fetch, 10 s timeout, logs each call as a SourceRef.
// (replayFetcher and recordingFetcher live in fixtures.ts: they need node:fs, and this file must
// also run in the Cloudflare Worker.)
// - replayFetcher:    reads recorded responses from a fixture directory; a missing key is an error,
//                     never a live call (eval/README.md "Fixture replay").
// - recordingFetcher: wraps another fetcher (live by default) and saves every response it gets.
//
// Fetchers DO throw (FetchError) on timeouts, network errors and missing fixtures. Agents must
// catch and turn that into an AgentResult status + warning; agents themselves never throw.
//
// HTTP error statuses (404, 500, …) are NOT thrown: they are returned with `ok: false` so agents
// can tell "package not found" apart from "upstream down". They are also recorded and replayed.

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

// ---------- Shared helpers ----------

/** @internal shared with fixtures.ts */
export function serializeBody(body: unknown): string | undefined {
  if (body === undefined) return undefined;
  return typeof body === "string" ? body : JSON.stringify(body);
}

/** Normalized request key: `METHOD url sha1(body)`. A request without a body hashes "". */

/** @internal shared with fixtures.ts */
export function makeResponse(url: string, status: number, text: string, source: SourceRef): FetchResponse {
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

/** @internal shared with fixtures.ts */
export function lowercaseKeys(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) out[k.toLowerCase()] = v;
  return out;
}

/** @internal shared with fixtures.ts */
export function errorMessage(err: unknown): string {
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
