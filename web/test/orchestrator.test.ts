import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { replayFetcher } from "@dra/core";
import { createWorker } from "../../packages/worker/src/index.js";
import { runLive, type LiveState } from "../src/lib/orchestrator";
import { parseRoute, parseSpec } from "../src/lib/router";

const LODASH = fileURLToPath(new URL("../../packages/core/test/fixtures/pipeline/lodash-4.17.15", import.meta.url));
const NOW = () => new Date("2026-11-30T00:00:00.000Z");

class KV {
  m = new Map<string, string>();
  async get(k: string, t?: string) {
    const v = this.m.get(k);
    return v === undefined ? null : t === "json" ? JSON.parse(v) : v;
  }
  async put(k: string, v: string) {
    this.m.set(k, v);
  }
}

/** The real Worker, called in-process instead of over the network. */
function workerFetch(opts: { fail?: (path: string) => Response | null } = {}) {
  const worker = createWorker({ makeFetcher: () => replayFetcher(LODASH), now: NOW });
  const env = { CACHE: new KV() as unknown as KVNamespace, CURSOR_SECRET: "t" };
  const calls: string[] = [];
  const impl = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    calls.push(path);
    const forced = opts.fail?.(path);
    if (forced) return forced;
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} };
    const res = await worker.fetch!(new Request(url, init) as never, env as never, ctx as never);
    await Promise.all(pending);
    return res;
  }) as typeof fetch;
  return { impl, calls };
}

describe("runLive (browser orchestration over the Worker)", () => {
  it("parse → vulns ∥ health → fix → verdict, with lane updates along the way", async () => {
    const { impl, calls } = workerFetch();
    const updates: LiveState[] = [];
    const state = await runLive({ name: "lodash", version: "4.17.15" }, { baseUrl: "http://w.test/", fetchImpl: impl, now: NOW, onUpdate: (s) => updates.push(s) });

    expect(calls).toEqual(["/api/parse", "/api/vulns", "/api/health", "/api/fix", "/api/verdict"]);
    expect(state.done).toBe(true);
    expect(state.fatal).toBeNull();
    expect(state.run).toMatchObject({ mode: "live", schemaVersion: 1, rulesVersion: "rules-v1", input: { name: "lodash", version: "4.17.15" } });
    expect(state.run!.summary.data).toMatchObject({ ruleVerdict: "ADOPT_WITH_CONDITIONS", firedRules: ["R1"], aiGenerated: false });
    expect(Object.fromEntries(Object.entries(state.lanes).map(([a, l]) => [a, l.status]))).toEqual({
      parser: "ok",
      vulnerability: "ok",
      health: "partial", // no GitHub token in the recording
      fix: "ok",
      summary: "ok",
    });
    expect(state.lanes.fix.detail).toBe("upgrade to 4.18.1");
    // Lanes went through "running" before settling, and vulns/health ran concurrently.
    expect(updates.some((u) => u.lanes.parser.status === "running")).toBe(true);
    expect(updates.some((u) => u.lanes.vulnerability.status === "running" && u.lanes.health.status === "running")).toBe(true);
  });

  it("package not found → fatal message, later lanes failed, no further calls", async () => {
    const { impl, calls } = workerFetch();
    const state = await runLive({ name: "lodash", version: "0.0.0-nope" }, { baseUrl: "http://w.test", fetchImpl: impl, now: NOW });
    expect(calls).toEqual(["/api/parse"]);
    expect(state.fatal).toBeTruthy();
    expect(state.run).toBeNull();
    expect(state.lanes.summary.status).toBe("failed");
  });

  it("a failing agent endpoint degrades the run instead of stopping it", async () => {
    const { impl, calls } = workerFetch({
      fail: (p) => (p === "/api/vulns" ? new Response(JSON.stringify({ error: "Internal error" }), { status: 500 }) : null),
    });
    const state = await runLive({ name: "lodash", version: "4.17.15" }, { baseUrl: "http://w.test", fetchImpl: impl, now: NOW });
    expect(calls).not.toContain("/api/fix"); // nothing to fix without findings
    expect(state.lanes.vulnerability).toMatchObject({ status: "failed", warnings: ["Internal error"] });
    expect(state.lanes.fix.status).toBe("failed");
    expect(state.run!.summary.data).toMatchObject({ confidence: "LOW", firedRules: ["R4"], ruleVerdict: "ADOPT_WITH_CONDITIONS" });
  });

  it("an unreachable Worker is reported plainly", async () => {
    const impl = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const state = await runLive({ name: "lodash", version: null }, { baseUrl: "http://down.test", fetchImpl: impl, now: NOW });
    expect(state.fatal).toMatch(/unreachable \(http:\/\/down\.test\)/);
  });
});

describe("router", () => {
  it.each([
    ["", { page: "home" }],
    ["#/", { page: "home" }],
    ["#/how", { page: "how" }],
    ["#/eval", { page: "eval" }],
    ["#/run/lodash%404.17.15", { page: "live", name: "lodash", version: "4.17.15" }],
    ["#/run/%40colors%2Fcolors", { page: "live", name: "@colors/colors", version: null }],
    ["#/curated/%40colors%2Fcolors%401.6.0.json", { page: "curated", path: "@colors/colors@1.6.0.json" }],
    ["#/nope", { page: "missing" }],
  ])("%s", (hash, route) => {
    expect(parseRoute(hash)).toEqual(route);
  });

  it("parseSpec", () => {
    expect(parseSpec(" express ")).toEqual({ name: "express", version: null });
    expect(parseSpec("@scope/pkg@1.0.0")).toEqual({ name: "@scope/pkg", version: "1.0.0" });
  });
});
