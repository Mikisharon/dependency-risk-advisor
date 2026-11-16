import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { SourceRef } from "../src/contracts.js";
import { analyze, encodeName, isValidNpmName, NODE_CAP } from "../src/agents/parser.js";
import { FetchError, replayFetcher, type FetchRequest, type FetchResponse, type Fetcher } from "../src/fetcher.js";

const FIXTURES = fileURLToPath(new URL("./fixtures/parser/", import.meta.url));
const NOW = () => new Date("2026-11-16T00:00:00.000Z");
const replay = (id: string) => ({ fetcher: replayFetcher(FIXTURES + id), now: NOW });

const DEPS = "https://api.deps.dev/v3/systems/npm/packages/";

/** In-memory fetcher for edge cases that real fixtures can't easily produce. */
type Route = { status?: number; body: unknown } | FetchError;
function fakeFetcher(routes: Record<string, Route>): Fetcher & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    sources: [],
    async fetch(req: FetchRequest): Promise<FetchResponse> {
      calls.push(req.url);
      const route = routes[req.url];
      if (route === undefined) throw new FetchError("missing-fixture", `no route for ${req.url}`, req.url);
      if (route instanceof FetchError) throw route;
      const status = route.status ?? 200;
      const text = typeof route.body === "string" ? route.body : JSON.stringify(route.body);
      const source: SourceRef = { name: "deps.dev", url: req.url, fetchedAt: NOW().toISOString() };
      return { url: req.url, status, ok: status < 300, text, source, json: () => JSON.parse(text) };
    },
  };
}

const vk = (name: string, version: string) => ({ system: "NPM", name, version });
const versionsOf = (name: string, list: string[], def: string) => ({
  packageKey: { system: "NPM", name },
  versions: list.map((v) => ({ versionKey: vk(name, v), isDefault: v === def })),
});
const node = (name: string, version: string, relation: string, errors: string[] = []) => ({
  versionKey: vk(name, version),
  bundled: false,
  relation,
  errors,
});
const edge = (fromNode: number, toNode: number, requirement = "^1.0.0") => ({ fromNode, toNode, requirement });
const graphUrl = (name: string, version: string) => `${DEPS}${encodeName(name)}/versions/${version}:dependencies`;

describe("parser — recorded fixtures (acceptance tests)", () => {
  it("express (latest) → SELF first, ≥ 20 dependencies, all non-SELF depths ≥ 1", async () => {
    const r = await analyze({ name: "express", version: null }, replay("express"));

    expect(r.agent).toBe("parser");
    expect(r.status).toBe("ok");
    expect(r.warnings).toEqual([]);
    const d = r.data!;
    expect(d.requestedVersion).toBeNull();
    expect(d.root.name).toBe("express");
    expect(d.nodes[0]).toMatchObject({ ...d.root, relation: "SELF", depth: 0 });
    expect(d.nodes.filter((n) => n.relation !== "SELF").length).toBeGreaterThanOrEqual(20);
    expect(d.nodes.slice(1).every((n) => n.depth >= 1)).toBe(true);
    expect(d.nodes.filter((n) => n.relation === "DIRECT").every((n) => n.depth === 1)).toBe(true);
    expect(d.truncated).toBe(false);
    // edges point at valid indices
    expect(d.edges.every((e) => d.nodes[e.from] && d.nodes[e.to])).toBe(true);
    // every upstream call is in sources
    expect(r.sources.map((s) => s.url)).toEqual([
      `${DEPS}express`,
      `${DEPS}express/versions/${d.root.version}:dependencies`,
    ]);
    expect(r.sources.every((s) => s.name === "deps.dev")).toBe(true);
  });

  it("@colors/colors → scoped name is percent-encoded", async () => {
    const r = await analyze({ name: "@colors/colors", version: null }, replay("colors-scoped"));
    expect(r.status).toBe("ok");
    expect(r.data!.root.name).toBe("@colors/colors");
    expect(r.sources[0]!.url).toBe(`${DEPS}%40colors%2Fcolors`);
  });

  it("lodash@0.0.0-does-not-exist → failed with 'Version … not found'", async () => {
    const r = await analyze({ name: "lodash", version: "0.0.0-does-not-exist" }, replay("lodash-missing-version"));
    expect(r.status).toBe("failed");
    expect(r.data).toBeNull();
    expect(r.warnings).toEqual(["Version 0.0.0-does-not-exist not found"]);
    expect(r.sources).toHaveLength(1);
  });

  it("unknown package (404) → failed 'Package not found on npm'", async () => {
    const r = await analyze({ name: "zz-no-such-pkg-xq", version: null }, replay("not-found"));
    expect(r.status).toBe("failed");
    expect(r.warnings).toEqual(["Package not found on npm"]);
  });

  it("legacy uppercase name JSONStream keeps its case (not lowercased)", async () => {
    const r = await analyze({ name: "JSONStream", version: "1.3.5" }, replay("jsonstream-legacy"));
    expect(r.status).toBe("ok");
    expect(r.data!.root).toEqual({ name: "JSONStream", version: "1.3.5" });
    expect(r.data!.requestedVersion).toBe("1.3.5");
  });

  it("replaying a fixture yields byte-identical output (determinism)", async () => {
    const a = await analyze({ name: "express", version: null }, replay("express"));
    const b = await analyze({ name: "express", version: null }, replay("express"));
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });
});

describe("parser — input validation", () => {
  it.each(["express", "@colors/colors", "JSONStream", "lodash.merge", "a-b_c~d"])("accepts %s", (n) => {
    expect(isValidNpmName(n)).toBe(true);
  });
  it.each(["", ".hidden", "_private", "has space", "@scope/", "a/b", "x".repeat(215), "café"])(
    "rejects %j",
    (n) => {
      expect(isValidNpmName(n)).toBe(false);
    },
  );

  it("trims the name and fails invalid names without any network call", async () => {
    const f = fakeFetcher({});
    const r = await analyze({ name: "  bad name  ", version: null }, { fetcher: f, now: NOW });
    expect(r.status).toBe("failed");
    expect(r.warnings[0]).toContain('Invalid npm package name "bad name"');
    expect(f.calls).toEqual([]);
  });

  it.each(["^1.2.0", "~1.2", ">=1.0.0", "1.x"])("rejects range %s with a clear message", async (range) => {
    const f = fakeFetcher({});
    const r = await analyze({ name: "lodash", version: range }, { fetcher: f, now: NOW });
    expect(r.status).toBe("failed");
    expect(r.warnings[0]).toMatch(/Version ranges are not supported/);
    expect(f.calls).toEqual([]);
  });

  it("rejects tags and junk as invalid versions", async () => {
    const r = await analyze({ name: "lodash", version: "latest" }, { fetcher: fakeFetcher({}), now: NOW });
    expect(r.status).toBe("failed");
    expect(r.warnings[0]).toMatch(/not a valid version/);
  });

  it("treats an empty version as latest", async () => {
    const f = fakeFetcher({
      [`${DEPS}p`]: { body: versionsOf("p", ["1.0.0"], "1.0.0") },
      [graphUrl("p", "1.0.0")]: { body: { nodes: [node("p", "1.0.0", "SELF")], edges: [], error: "" } },
    });
    const r = await analyze({ name: "p", version: "  " }, { fetcher: f, now: NOW });
    expect(r.status).toBe("ok");
    expect(r.data!.requestedVersion).toBeNull();
  });
});

describe("parser — failure handling", () => {
  const pkg = { [`${DEPS}p`]: { body: versionsOf("p", ["1.0.0", "2.0.0"], "2.0.0") } };

  it("timeout on the package lookup → failed", async () => {
    const f = fakeFetcher({ [`${DEPS}p`]: new FetchError("timeout", "timed out", `${DEPS}p`) });
    const r = await analyze({ name: "p", version: null }, { fetcher: f, now: NOW });
    expect(r.status).toBe("failed");
    expect(r.warnings[0]).toMatch(/timed out/);
  });

  it("timeout on the dependency graph → failed (parser.md: timeout = failed)", async () => {
    const f = fakeFetcher({
      ...pkg,
      [graphUrl("p", "2.0.0")]: new FetchError("timeout", "timed out", graphUrl("p", "2.0.0")),
    });
    const r = await analyze({ name: "p", version: null }, { fetcher: f, now: NOW });
    expect(r.status).toBe("failed");
  });

  it("HTTP 500 on the package lookup → failed", async () => {
    const f = fakeFetcher({ [`${DEPS}p`]: { status: 500, body: "oops" } });
    const r = await analyze({ name: "p", version: null }, { fetcher: f, now: NOW });
    expect(r.status).toBe("failed");
    expect(r.warnings[0]).toMatch(/HTTP 500/);
  });

  it.each([
    ["HTTP error", { status: 404, body: "dependencies not found" }],
    ["network error", new FetchError("network", "socket hang up", "x")],
    ["malformed body", { body: { nodes: "nope" } }],
  ])("dependency graph %s → partial, SELF only, 'Dependency graph unavailable'", async (_label, route) => {
    const f = fakeFetcher({ ...pkg, [graphUrl("p", "2.0.0")]: route as Route });
    const r = await analyze({ name: "p", version: null }, { fetcher: f, now: NOW });
    expect(r.status).toBe("partial");
    expect(r.data!.nodes).toEqual([{ name: "p", version: "2.0.0", relation: "SELF", depth: 0 }]);
    expect(r.data!.edges).toEqual([]);
    expect(r.warnings[0]).toMatch(/^Dependency graph unavailable/);
  });

  it("no single default version → failed, never a guess", async () => {
    const f = fakeFetcher({ [`${DEPS}p`]: { body: versionsOf("p", ["1.0.0"], "none") } });
    const r = await analyze({ name: "p", version: null }, { fetcher: f, now: NOW });
    expect(r.status).toBe("failed");
    expect(r.warnings[0]).toMatch(/default/);
  });

  it("unexpected package response shape → failed", async () => {
    const f = fakeFetcher({ [`${DEPS}p`]: { body: { something: "else" } } });
    const r = await analyze({ name: "p", version: null }, { fetcher: f, now: NOW });
    expect(r.status).toBe("failed");
  });

  it("never throws, even if the fetcher throws something unexpected", async () => {
    const f: Fetcher = {
      sources: [],
      fetch: () => {
        throw new Error("boom");
      },
    };
    await expect(analyze({ name: "p", version: null }, { fetcher: f, now: NOW })).resolves.toMatchObject({
      status: "failed",
      data: null,
    });
  });

  it("resolution errors reported by deps.dev → partial with a warning", async () => {
    const f = fakeFetcher({
      ...pkg,
      [graphUrl("p", "2.0.0")]: {
        body: {
          nodes: [node("p", "2.0.0", "SELF"), node("q", "1.0.0", "DIRECT", ["could not resolve"])],
          edges: [edge(0, 1)],
          error: "partial resolution",
        },
      },
    });
    const r = await analyze({ name: "p", version: null }, { fetcher: f, now: NOW });
    expect(r.status).toBe("partial");
    expect(r.data!.nodes).toHaveLength(2);
    expect(r.warnings).toEqual([
      "deps.dev reported a resolution problem: partial resolution",
      "deps.dev could not fully resolve 1 node(s); the tree may be incomplete",
    ]);
  });
});

describe("parser — graph shaping", () => {
  it("computes BFS depth (shortest path) and puts SELF first even if deps.dev doesn't", async () => {
    // 0:a(DIRECT) 1:root(SELF) 2:b(INDIRECT via a) ; root→a, a→b, root→b? no: b only via a
    const f = fakeFetcher({
      [`${DEPS}root`]: { body: versionsOf("root", ["1.0.0"], "1.0.0") },
      [graphUrl("root", "1.0.0")]: {
        body: {
          nodes: [node("a", "1.0.0", "DIRECT"), node("root", "1.0.0", "SELF"), node("b", "2.0.0", "INDIRECT")],
          edges: [edge(1, 0, "^1"), edge(0, 2, "^2")],
          error: "",
        },
      },
    });
    const r = await analyze({ name: "root", version: null }, { fetcher: f, now: NOW });
    expect(r.status).toBe("ok");
    expect(r.data!.nodes).toEqual([
      { name: "root", version: "1.0.0", relation: "SELF", depth: 0 },
      { name: "a", version: "1.0.0", relation: "DIRECT", depth: 1 },
      { name: "b", version: "2.0.0", relation: "INDIRECT", depth: 2 },
    ]);
    // edges remapped to the new indices
    expect(r.data!.edges).toEqual([
      { from: 0, to: 1, requirement: "^1" },
      { from: 1, to: 2, requirement: "^2" },
    ]);
  });

  it("handles proto3-style omitted fromNode (0) in edges", async () => {
    const f = fakeFetcher({
      [`${DEPS}root`]: { body: versionsOf("root", ["1.0.0"], "1.0.0") },
      [graphUrl("root", "1.0.0")]: {
        body: { nodes: [node("root", "1.0.0", "SELF"), node("a", "1.0.0", "DIRECT")], edges: [{ toNode: 1, requirement: "*" }] },
      },
    });
    const r = await analyze({ name: "root", version: null }, { fetcher: f, now: NOW });
    expect(r.data!.edges).toEqual([{ from: 0, to: 1, requirement: "*" }]);
  });

  it("drops nodes unreachable from SELF with a warning (partial)", async () => {
    const f = fakeFetcher({
      [`${DEPS}root`]: { body: versionsOf("root", ["1.0.0"], "1.0.0") },
      [graphUrl("root", "1.0.0")]: {
        body: { nodes: [node("root", "1.0.0", "SELF"), node("orphan", "1.0.0", "INDIRECT")], edges: [], error: "" },
      },
    });
    const r = await analyze({ name: "root", version: null }, { fetcher: f, now: NOW });
    expect(r.status).toBe("partial");
    expect(r.data!.nodes).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/not reachable/);
  });

  it(`caps the tree at ${NODE_CAP} nodes, keeping the shallowest, truncated = true`, async () => {
    // root → 300 direct deps; each direct dep i → one indirect dep i (depth 2). Total 601 nodes.
    const nodes = [node("root", "1.0.0", "SELF")];
    const edges = [];
    for (let i = 0; i < 300; i++) {
      nodes.push(node(`d${i}`, "1.0.0", "DIRECT"));
      edges.push(edge(0, nodes.length - 1));
    }
    for (let i = 0; i < 300; i++) {
      nodes.push(node(`t${i}`, "1.0.0", "INDIRECT"));
      edges.push(edge(1 + i, nodes.length - 1));
    }
    const f = fakeFetcher({
      [`${DEPS}root`]: { body: versionsOf("root", ["1.0.0"], "1.0.0") },
      [graphUrl("root", "1.0.0")]: { body: { nodes, edges, error: "" } },
    });
    const r = await analyze({ name: "root", version: null }, { fetcher: f, now: NOW });

    expect(r.status).toBe("partial");
    const d = r.data!;
    expect(d.truncated).toBe(true);
    expect(d.nodes).toHaveLength(NODE_CAP);
    expect(d.nodes.filter((n) => n.depth === 1)).toHaveLength(300);
    expect(d.nodes.filter((n) => n.depth === 2)).toHaveLength(NODE_CAP - 301);
    expect(d.edges.every((e) => e.from < NODE_CAP && e.to < NODE_CAP)).toBe(true);
    expect(d.edges).toHaveLength(NODE_CAP - 1);
    expect(r.warnings[0]).toMatch(/601 nodes; kept the 500 closest/);
  });

  it("records timing from the injected clock", async () => {
    let t = 0;
    const now = () => new Date(Date.UTC(2026, 10, 16) + (t += 25));
    const r = await analyze({ name: "express", version: null }, { fetcher: replayFetcher(FIXTURES + "express"), now });
    expect(r.startedAt).toBe("2026-11-16T00:00:00.025Z");
    expect(r.durationMs).toBe(25);
  });
});
