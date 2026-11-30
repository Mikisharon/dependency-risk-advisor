import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  FetchError,
  replayFetcher,
  sourceNameFor,
  type AgentResult,
  type FetchRequest,
  type FetchResponse,
  type Fetcher,
  type ParserOutput,
  type SummaryOutput,
  type VulnerabilityOutput,
} from "@dra/core";
import { budgetFetcher } from "../src/budget.js";
import { cacheKey } from "../src/cache.js";
import { createWorker, type Env } from "../src/index.js";
import { HYDRATE_PER_CALL, type WorkerDeps } from "../src/handlers.js";
import { isAllowedOrigin } from "../src/http.js";

const LODASH = fileURLToPath(new URL("../../core/test/fixtures/pipeline/lodash-4.17.15", import.meta.url));
const NOW = () => new Date("2026-11-30T00:00:00.000Z");
const PAGES = "https://someone.github.io";

// ---------- fakes ----------

class FakeKV {
  store = new Map<string, string>();
  puts: { key: string; ttl: number | undefined }[] = [];
  failReads = false;
  async get(key: string, type?: string) {
    if (this.failReads) throw new Error("KV down");
    const v = this.store.get(key);
    return v === undefined ? null : type === "json" ? JSON.parse(v) : v;
  }
  async put(key: string, value: string, opts?: { expirationTtl?: number }) {
    this.store.set(key, value);
    this.puts.push({ key, ttl: opts?.expirationTtl });
  }
}

/** Counts calls per worker invocation (the budget wrapper is created per request). */
function counting(make: () => Fetcher) {
  const perCall: number[] = [];
  const makeFetcher = () => {
    const inner = make();
    const i = perCall.push(0) - 1;
    return {
      sources: [],
      fetch: async (req: FetchRequest) => {
        perCall[i]!++;
        return inner.fetch(req);
      },
    } as Fetcher;
  };
  return { makeFetcher, perCall };
}

function setup(opts: { make?: () => Fetcher; env?: Partial<Env> } = {}) {
  const kv = new FakeKV();
  const env = { CACHE: kv as unknown as KVNamespace, ALLOWED_ORIGINS: PAGES, CURSOR_SECRET: "test-secret", ...opts.env } as Env;
  const counter = counting(opts.make ?? (() => replayFetcher(LODASH)));
  const deps: Partial<WorkerDeps> = { makeFetcher: counter.makeFetcher, now: NOW };
  const worker = createWorker(deps);
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;

  const call = async (path: string, body: unknown, init: { origin?: string | null; method?: string } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    const origin = init.origin === undefined ? PAGES : init.origin;
    if (origin) headers.origin = origin;
    const req = new Request(`https://worker.test${path}`, {
      method: init.method ?? "POST",
      headers,
      body: init.method && init.method !== "POST" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const res = await worker.fetch!(req as never, env, ctx);
    await Promise.all(pending.splice(0));
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
  };
  return { call, kv, perCall: counter.perCall };
}

const pkg = { name: "lodash", version: "4.17.15" };

// ---------- CORS and HTTP ----------

describe("CORS", () => {
  it.each([
    [PAGES, true],
    ["http://localhost:5173", true],
    ["http://127.0.0.1:8787", true],
    ["https://evil.example", false],
    ["https://someone.github.io.evil.example", false],
    ["http://localhost.evil.example", false],
    ["null", false],
    [null, true], // not a browser (curl)
  ])("%s → %s", (origin, allowed) => {
    expect(isAllowedOrigin(origin, { ALLOWED_ORIGINS: PAGES })).toBe(allowed);
  });

  it("rejects disallowed origins before doing any work", async () => {
    const { call, perCall } = setup();
    const r = await call("/api/parse", pkg, { origin: "https://evil.example" });
    expect(r.status).toBe(403);
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
    expect(perCall).toEqual([]);
  });

  it("answers preflight for allowed origins and echoes the origin", async () => {
    const { call } = setup();
    const r = await call("/api/parse", null, { origin: "http://localhost:5173", method: "OPTIONS" });
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(r.headers.get("access-control-allow-methods")).toBe("POST, OPTIONS");
  });
});

describe("HTTP errors", () => {
  it("404 unknown path, 405 wrong method, 400 bad JSON / name / version", async () => {
    const { call } = setup();
    expect((await call("/api/nope", pkg)).status).toBe(404);
    expect((await call("/api/parse", null, { method: "GET" })).status).toBe(405);
    expect((await call("/api/parse", "{not json")).status).toBe(400);
    expect((await call("/api/parse", { name: "Bad Name!" })).body.error).toMatch(/valid npm package name/);
    expect((await call("/api/health", { name: "lodash", version: "^4" })).body.error).toMatch(/exact version/);
  });
});

// ---------- full pipeline (recorded lodash@4.17.15) ----------

describe("pipeline over the Worker", () => {
  it("parse → vulns ∥ health → fix → verdict; caches only ok results from trusted inputs", async () => {
    const { call, kv, perCall } = setup();

    const parse = await call("/api/parse", pkg);
    expect(parse.status).toBe(200);
    expect(parse.body).toMatchObject({ cached: false, result: { agent: "parser", status: "ok" } });

    const vulns = await call("/api/vulns", pkg); // tree comes from the KV cache
    expect(vulns.body).toMatchObject({ cursor: null, progress: { hydrated: 5, total: 5 } });
    expect(vulns.body.result).toMatchObject({ agent: "vulnerability", status: "ok" });

    const health = await call("/api/health", pkg);
    expect(health.body.result.status).toBe("partial"); // no GITHUB_TOKEN → archived unknown

    const fix = await call("/api/fix", pkg);
    expect(fix.body.result.data.recommended).toMatchObject({ targetVersion: "4.18.1", semverJump: "minor" });

    const verdict = await call("/api/verdict", { ...pkg, health: health.body.result });
    const s: SummaryOutput = verdict.body.result.data;
    expect(s).toMatchObject({ ruleVerdict: "ADOPT_WITH_CONDITIONS", firedRules: ["R1"], recommendedAction: "Upgrade to 4.18.1" });
    expect(verdict.body.rulesVersion).toBe("rules-v1");

    // parse, vulns, fix cached for 24 h; partial health and the verdict are not.
    expect(kv.puts.map((p) => p.key)).toEqual(
      (["parser", "vulnerability", "fix"] as const).map((a) => cacheKey(a, "lodash", "4.17.15")),
    );
    expect(kv.puts.every((p) => p.ttl === 86_400)).toBe(true);
    expect(Math.max(...perCall)).toBeLessThanOrEqual(50);
    // parse, vulns (1 batch + 5 hydrations), health (5; no GitHub without a token), fix, verdict (none)
    expect(perCall).toEqual([2, 6, 5, 1, 0]);

    // Second visitor: served from KV with no upstream calls.
    const again = await call("/api/parse", pkg);
    expect(again.body.cached).toBe(true);
    expect(perCall).toHaveLength(5); // no new fetcher was even created
  });

  it("results computed from a client-sent tree are returned but never cached (no cache poisoning)", async () => {
    const { call, kv } = setup();
    const tree: ParserOutput = (await call("/api/parse", { name: "lodash", version: "4.17.15" })).body.result.data;
    kv.store.clear();
    kv.puts.length = 0;

    const vulns = await call("/api/vulns", { ...pkg, tree });
    expect(vulns.body.result.status).toBe("ok");
    const fix = await call("/api/fix", { ...pkg, tree, vulnerability: vulns.body.result });
    expect(fix.body.result.status).toBe("ok");
    expect(kv.puts).toEqual([]);
  });

  it("vulns without a cached or supplied tree is a 400, not a guess", async () => {
    const { call } = setup();
    expect((await call("/api/vulns", pkg)).body.error).toMatch(/call \/api\/parse first/);
  });

  it("a tree for a different package is rejected", async () => {
    const { call } = setup();
    const tree = (await call("/api/parse", pkg)).body.result.data;
    expect((await call("/api/vulns", { name: "lodash", version: "4.17.21", tree })).status).toBe(400);
  });

  it("verdict without the parser result fails (no package, no verdict)", async () => {
    const { call } = setup();
    const r = await call("/api/verdict", pkg);
    expect(r.body.result).toMatchObject({ status: "failed", data: null });
  });

  it("a KV outage never fails the request", async () => {
    const { call, kv } = setup();
    kv.failReads = true;
    expect((await call("/api/parse", pkg)).body.result.status).toBe("ok");
  });
});

// ---------- hydration cap and cursor ----------

const MANY = 95;
const ids = Array.from({ length: MANY }, (_, i) => `GHSA-test-${String(i).padStart(3, "0")}`);
const tree: ParserOutput = {
  root: { name: "big", version: "1.0.0" },
  requestedVersion: "1.0.0",
  nodes: [{ name: "big", version: "1.0.0", relation: "SELF", depth: 0 }],
  edges: [],
  truncated: false,
};

function osvFake(failIds: string[] = []): () => Fetcher {
  return () => ({
    sources: [],
    async fetch(req): Promise<FetchResponse> {
      let status = 200;
      let body: unknown;
      if (req.url === "https://api.osv.dev/v1/querybatch") body = { results: [{ vulns: ids.map((id) => ({ id })) }] };
      else {
        const id = decodeURIComponent(req.url.split("/").pop()!);
        if (failIds.includes(id)) throw new FetchError("timeout", "timed out", req.url);
        body = {
          id,
          summary: `Issue ${id}`,
          database_specific: { severity: "HIGH" },
          affected: [{ package: { ecosystem: "npm", name: "big" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.0.1" }] }] }],
        };
      }
      const text = JSON.stringify(body);
      return { url: req.url, status, ok: true, text, json: () => JSON.parse(text), source: { name: sourceNameFor(req.url), url: req.url, fetchedAt: NOW().toISOString() } };
    },
  });
}
const big = { name: "big", version: "1.0.0" };

async function drain(call: ReturnType<typeof setup>["call"], first: unknown) {
  const responses = [await call("/api/vulns", first)];
  while (responses.at(-1)!.body.cursor) {
    responses.push(await call("/api/vulns", { ...big, cursor: responses.at(-1)!.body.cursor }));
  }
  return responses;
}

describe("/api/vulns hydration cap", () => {
  it(`hydrates at most ${HYDRATE_PER_CALL} IDs per call and continues with a cursor`, async () => {
    const { call, kv, perCall } = setup({ make: osvFake() });
    kv.store.set(cacheKey("parser", "big", "1.0.0"), JSON.stringify({ agent: "parser", status: "ok", data: tree, warnings: [], sources: [] }));

    const responses = await drain(call, big);
    expect(responses.map((r) => r.body.progress)).toEqual([
      { hydrated: 40, total: 95 },
      { hydrated: 80, total: 95 },
      { hydrated: 95, total: 95 },
    ]);
    expect(responses.slice(0, 2).every((r) => r.body.result === null)).toBe(true);
    expect(perCall).toEqual([41, 40, 15]); // first call also runs the querybatch

    const result: AgentResult<VulnerabilityOutput> = responses.at(-1)!.body.result;
    expect(result).toMatchObject({ agent: "vulnerability", status: "ok", startedAt: NOW().toISOString() });
    expect(result.data!.findings).toHaveLength(95);
    expect(result.data!.counts.HIGH).toBe(95);
    expect(result.sources).toHaveLength(96);
    expect(kv.puts.map((p) => p.key)).toEqual([cacheKey("vulnerability", "big", "1.0.0")]); // signed + trusted tree
  });

  it("rejects a tampered cursor or one for another package", async () => {
    const { call } = setup({ make: osvFake() });
    const first = await call("/api/vulns", { ...big, tree });
    const cursor: string = first.body.cursor;
    const [payload, sig] = cursor.split(".");
    const state = JSON.parse(Buffer.from(payload!, "base64url").toString());
    state.trusted = true;
    const forged = `${Buffer.from(JSON.stringify(state)).toString("base64url")}.${sig}`;
    expect((await call("/api/vulns", { ...big, cursor: forged })).body.error).toBe("Invalid cursor signature");
    expect((await call("/api/vulns", { name: "big", version: "2.0.0", cursor })).body.error).toMatch(/does not match/);
    expect((await call("/api/vulns", { ...big, cursor: "garbage" })).status).toBe(400);
  });

  it("without CURSOR_SECRET a multi-call result is never cached", async () => {
    const { call, kv } = setup({ make: osvFake(), env: { CURSOR_SECRET: undefined } });
    kv.store.set(cacheKey("parser", "big", "1.0.0"), JSON.stringify({ agent: "parser", status: "ok", data: tree, warnings: [], sources: [] }));
    const responses = await drain(call, big);
    expect(responses.at(-1)!.body.result.status).toBe("ok");
    expect(kv.puts).toEqual([]);
  });

  it("failed hydrations → partial with UNKNOWN severity, not cached", async () => {
    const { call, kv } = setup({ make: osvFake(["GHSA-test-007", "GHSA-test-090"]) });
    kv.store.set(cacheKey("parser", "big", "1.0.0"), JSON.stringify({ agent: "parser", status: "ok", data: tree, warnings: [], sources: [] }));
    const result = (await drain(call, big)).at(-1)!.body.result as AgentResult<VulnerabilityOutput>;
    expect(result.status).toBe("partial");
    expect(result.data!.counts.UNKNOWN).toBe(2);
    expect(result.warnings[0]).toMatch(/Details unavailable for 2 of 95/);
    expect(kv.puts).toEqual([]);
  });
});

describe("subrequest budget", () => {
  it("throws a FetchError past the limit (agents turn it into a warning)", async () => {
    const f = budgetFetcher(osvFake()(), 2);
    await f.fetch({ url: "https://api.osv.dev/v1/vulns/A" });
    await f.fetch({ url: "https://api.osv.dev/v1/vulns/B" });
    expect(f.remaining).toBe(0);
    await expect(f.fetch({ url: "https://api.osv.dev/v1/vulns/C" })).rejects.toThrow(/budget of 2/);
  });
});
