import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FetchError,
  fixtureFileName,
  liveFetcher,
  recordingFetcher,
  replayFetcher,
  requestKey,
  sourceNameFor,
  type Fetcher,
} from "../src/fetcher.js";

const FIXED_NOW = () => new Date("2026-11-16T12:00:00.000Z");

/** Fake fetch: routes by URL to canned responses; never touches the network. */
function fakeFetch(routes: Record<string, { status?: number; body: string }>) {
  return vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    const url = String(input);
    const route = routes[url];
    if (!route) throw new TypeError("fetch failed");
    return new Response(route.body, { status: route.status ?? 200 });
  });
}

/** Fake fetch that never answers until aborted. */
function hangingFetch() {
  return vi.fn(
    (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }),
  );
}

async function catchError(p: Promise<unknown>): Promise<FetchError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(FetchError);
    return err as FetchError;
  }
  throw new Error("expected promise to reject");
}

const DEPS_URL = "https://api.deps.dev/v3/systems/npm/packages/express";
const OSV_URL = "https://api.osv.dev/v1/querybatch";
const NPM_URL = "https://registry.npmjs.org/does-not-exist-xyz";

describe("sourceNameFor", () => {
  it.each([
    ["https://api.deps.dev/v3/x", "deps.dev"],
    ["https://api.osv.dev/v1/vulns/GHSA-1", "osv.dev"],
    ["https://registry.npmjs.org/express", "npm-registry"],
    ["https://api.npmjs.org/downloads/point/last-week/express", "npm-downloads"],
    ["https://api.github.com/repos/expressjs/express", "github"],
  ])("%s → %s", (url, name) => {
    expect(sourceNameFor(url)).toBe(name);
  });

  it("rejects unknown hosts instead of guessing", () => {
    expect(() => sourceNameFor("https://example.com/x")).toThrow(FetchError);
    expect(() => sourceNameFor("not a url")).toThrow(FetchError);
  });
});

describe("requestKey", () => {
  it("is METHOD url sha1(body)", () => {
    // sha1("") = da39a3ee…
    expect(requestKey("GET", DEPS_URL, undefined)).toBe(
      `GET ${DEPS_URL} da39a3ee5e6b4b0d3255bfef95601890afd80709`,
    );
    expect(requestKey("POST", OSV_URL, "{}")).toBe(`POST ${OSV_URL} bf21a9e8fbc5a3846fb05b4fa0859e0917b2202f`);
  });

  it("differs by body", () => {
    expect(requestKey("POST", OSV_URL, '{"a":1}')).not.toBe(requestKey("POST", OSV_URL, '{"a":2}'));
  });

  it("fixture file names are filesystem-safe and prefixed by host", () => {
    const name = fixtureFileName(requestKey("GET", DEPS_URL, undefined), DEPS_URL);
    expect(name).toMatch(/^api\.deps\.dev_[0-9a-f]{16}\.json$/);
  });
});

describe("liveFetcher", () => {
  it("returns status, text, parsed JSON and a SourceRef; logs the call", async () => {
    const fetchImpl = fakeFetch({ [DEPS_URL]: { body: '{"versions":[]}' } });
    const f = liveFetcher({ fetchImpl, now: FIXED_NOW });

    const res = await f.fetch({ url: DEPS_URL });

    expect(res.status).toBe(200);
    expect(res.ok).toBe(true);
    expect(res.json()).toEqual({ versions: [] });
    expect(res.source).toEqual({ name: "deps.dev", url: DEPS_URL, fetchedAt: "2026-11-16T12:00:00.000Z" });
    expect(f.sources).toEqual([res.source]);
  });

  it("sends POST bodies as JSON with a content-type", async () => {
    const fetchImpl = fakeFetch({ [OSV_URL]: { body: '{"results":[]}' } });
    const f = liveFetcher({ fetchImpl, now: FIXED_NOW });

    await f.fetch({ url: OSV_URL, method: "POST", body: { queries: [] } });

    const init = fetchImpl.mock.calls[0]![1]!;
    expect(init.method).toBe("POST");
    expect(init.body).toBe('{"queries":[]}');
    expect((init.headers as Record<string, string>)["content-type"]).toBe("application/json");
  });

  it("lets callers override accept without duplicating the header", async () => {
    const fetchImpl = fakeFetch({ [NPM_URL]: { body: "{}" } });
    const f = liveFetcher({ fetchImpl });

    await f.fetch({ url: NPM_URL, headers: { Accept: "application/vnd.npm.install-v1+json" } });

    expect(fetchImpl.mock.calls[0]![1]!.headers).toEqual({ accept: "application/vnd.npm.install-v1+json" });
  });

  it("returns HTTP errors instead of throwing, and still records the source", async () => {
    const f = liveFetcher({ fetchImpl: fakeFetch({ [NPM_URL]: { status: 404, body: '{"error":"Not found"}' } }) });

    const res = await f.fetch({ url: NPM_URL });

    expect(res.status).toBe(404);
    expect(res.ok).toBe(false);
    expect(f.sources).toHaveLength(1);
  });

  it("times out (default 10 s) with a FetchError of kind timeout", async () => {
    vi.useFakeTimers();
    try {
      const f = liveFetcher({ fetchImpl: hangingFetch() });
      const pending = catchError(f.fetch({ url: DEPS_URL }));
      await vi.advanceTimersByTimeAsync(9_999);
      await vi.advanceTimersByTimeAsync(1);
      const err = await pending;
      expect(err.kind).toBe("timeout");
      expect(err.message).toContain("10000 ms");
      expect(f.sources).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("wraps network failures as kind network", async () => {
    const f = liveFetcher({ fetchImpl: fakeFetch({}) });
    const err = await catchError(f.fetch({ url: DEPS_URL }));
    expect(err.kind).toBe("network");
    expect(f.sources).toEqual([]);
  });

  it("rejects unknown hosts before any request", async () => {
    const fetchImpl = fakeFetch({});
    const err = await catchError(liveFetcher({ fetchImpl }).fetch({ url: "https://evil.example/x" }));
    expect(err.kind).toBe("unknown-source");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("json() on a non-JSON body throws kind invalid-json", async () => {
    const f = liveFetcher({ fetchImpl: fakeFetch({ [DEPS_URL]: { body: "<html>" } }) });
    const res = await f.fetch({ url: DEPS_URL });
    expect(() => res.json()).toThrow(expect.objectContaining({ kind: "invalid-json" }));
  });
});

describe("recordingFetcher + replayFetcher", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dra-fixtures-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function recorder(): Fetcher {
    const live = liveFetcher({
      now: FIXED_NOW,
      fetchImpl: fakeFetch({
        [DEPS_URL]: { body: '{"versions":[{"versionKey":{"version":"5.1.0"},"isDefault":true}]}' },
        [OSV_URL]: { body: '{"results":[{"vulns":[{"id":"GHSA-1"}]}]}' },
        [NPM_URL]: { status: 404, body: '{"error":"Not found"}' },
      }),
    });
    return recordingFetcher(join(dir, "case-1"), live);
  }

  it("records responses (including 404s) that replay identically", async () => {
    const rec = recorder();
    const liveGet = await rec.fetch({ url: DEPS_URL });
    const livePost = await rec.fetch({ url: OSV_URL, method: "POST", body: { queries: [{ a: 1 }] } });
    const live404 = await rec.fetch({ url: NPM_URL });

    const replay = replayFetcher(join(dir, "case-1"));
    const get = await replay.fetch({ url: DEPS_URL });
    const post = await replay.fetch({ url: OSV_URL, method: "POST", body: { queries: [{ a: 1 }] } });
    const notFound = await replay.fetch({ url: NPM_URL });

    expect(get.json()).toEqual(liveGet.json());
    expect(post.json()).toEqual(livePost.json());
    expect(notFound.status).toBe(404);
    expect(notFound.ok).toBe(false);
    expect(notFound.json()).toEqual(live404.json());

    // fetchedAt comes from the recording, so replayed sources are deterministic.
    expect(replay.sources).toEqual(rec.sources);
    expect(replay.sources.map((s) => s.name)).toEqual(["deps.dev", "osv.dev", "npm-registry"]);
  });

  it("writes one readable JSON file per request, without request headers", async () => {
    const rec = recorder();
    await rec.fetch({ url: DEPS_URL, headers: { Authorization: "Bearer secret-token" } });

    const files = await readdir(join(dir, "case-1"));
    expect(files).toHaveLength(1);
    const raw = await readFile(join(dir, "case-1", files[0]!), "utf8");
    expect(raw).not.toContain("secret-token");
    const saved = JSON.parse(raw);
    expect(saved).toMatchObject({
      key: requestKey("GET", DEPS_URL, undefined),
      method: "GET",
      url: DEPS_URL,
      requestBody: null,
      status: 200,
      fetchedAt: "2026-11-16T12:00:00.000Z",
      body: { versions: [{ versionKey: { version: "5.1.0" }, isDefault: true }] },
    });
  });

  it("missing key is an error, never a live call", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      await recorder().fetch({ url: DEPS_URL });
      const replay = replayFetcher(join(dir, "case-1"));

      const err = await catchError(replay.fetch({ url: OSV_URL, method: "POST", body: { queries: [] } }));
      expect(err.kind).toBe("missing-fixture");
      expect(err.message).toContain(`POST ${OSV_URL}`);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(replay.sources).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("a different body is a different key", async () => {
    await recorder().fetch({ url: OSV_URL, method: "POST", body: { queries: [{ a: 1 }] } });
    const err = await catchError(
      replayFetcher(join(dir, "case-1")).fetch({ url: OSV_URL, method: "POST", body: { queries: [{ a: 2 }] } }),
    );
    expect(err.kind).toBe("missing-fixture");
  });

  it("a missing fixture directory is a missing-fixture error", async () => {
    const err = await catchError(replayFetcher(join(dir, "nope")).fetch({ url: DEPS_URL }));
    expect(err.kind).toBe("missing-fixture");
  });

  it("does not record network failures", async () => {
    const rec = recordingFetcher(join(dir, "case-2"), liveFetcher({ fetchImpl: fakeFetch({}) }));
    const err = await catchError(rec.fetch({ url: DEPS_URL }));
    expect(err.kind).toBe("network");
    await expect(readdir(join(dir, "case-2"))).rejects.toThrow();
  });

  it("preserves non-JSON bodies as text", async () => {
    const live = liveFetcher({ fetchImpl: fakeFetch({ [DEPS_URL]: { status: 502, body: "Bad Gateway" } }) });
    await recordingFetcher(join(dir, "case-3"), live).fetch({ url: DEPS_URL });
    const res = await replayFetcher(join(dir, "case-3")).fetch({ url: DEPS_URL });
    expect(res.status).toBe(502);
    expect(res.text).toBe("Bad Gateway");
  });
});
