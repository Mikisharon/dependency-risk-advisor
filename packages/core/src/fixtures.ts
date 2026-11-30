// Fixture replay and recording (eval/README.md "Fixture replay"). Node-only (node:fs, node:crypto),
// so it is kept out of fetcher.ts, which the Cloudflare Worker also imports.

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SourceRef } from "./contracts.js";
import {
  errorMessage,
  FetchError,
  liveFetcher,
  makeResponse,
  serializeBody,
  sourceNameFor,
  type Fetcher,
  type HttpMethod,
} from "./fetcher.js";

// ---------- Request keys and fixture files ----------

function sha1(text: string): string {
  return createHash("sha1").update(text, "utf8").digest("hex");
}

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
