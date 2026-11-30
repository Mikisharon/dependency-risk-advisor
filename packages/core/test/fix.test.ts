import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Finding, ParserOutput, SourceRef, VulnerabilityOutput } from "../src/contracts.js";
import {
  analyze,
  computeFix,
  resolvesFinding,
  semverJump,
  TRANSITIVE_NOTE,
  type PublishedVersion,
} from "../src/agents/fix.js";
import { analyze as parse } from "../src/agents/parser.js";
import { analyze as scan } from "../src/agents/vulnerability.js";
import { FetchError, replayFetcher, sourceNameFor, type FetchResponse, type Fetcher } from "../src/fetcher.js";

const PIPELINE = fileURLToPath(new URL("./fixtures/pipeline/", import.meta.url));
const NOW = () => new Date("2026-11-30T00:00:00.000Z");

function finding(over: Partial<Finding> & { id: string }): Finding {
  return {
    aliases: [],
    package: { name: "pkg", version: "1.0.0" },
    relation: "SELF",
    severity: "HIGH",
    malicious: false,
    summary: "test",
    fixedVersions: ["1.0.1"],
    url: `https://osv.dev/vulnerability/${over.id}`,
    ...over,
  };
}

const v = (version: string, deprecated = false): PublishedVersion => ({ version, deprecated });
const VERSIONS = [
  v("0.9.0"),
  v("1.0.0"),
  v("1.0.1"),
  v("1.0.2"),
  v("1.1.0-beta.1"),
  v("1.1.0"),
  v("1.2.0"),
  v("2.0.0-rc.1"),
  v("2.0.0", true),
  v("2.0.1"),
];

describe("helpers", () => {
  it("semverJump", () => {
    expect(semverJump("4.17.15", "4.17.21")).toBe("patch");
    expect(semverJump("4.17.15", "4.18.1")).toBe("minor");
    expect(semverJump("1.0.0", "2.0.1")).toBe("major");
  });

  it("resolvesFinding: target must be ≥ every fixed version; empty never resolves", () => {
    const f = finding({ id: "A", fixedVersions: ["1.0.2", "0.9.5"] });
    expect(resolvesFinding("1.0.1", f)).toBe(false);
    expect(resolvesFinding("1.0.2", f)).toBe(true);
    expect(resolvesFinding("9.0.0", finding({ id: "B", fixedVersions: [] }))).toBe(false);
  });
});

describe("computeFix", () => {
  it("smallest patch/minor/major resolving all High/Critical; recommended = smallest jump", () => {
    const out = computeFix(
      "1.0.0",
      [finding({ id: "H1", fixedVersions: ["1.0.1"] }), finding({ id: "M1", severity: "MEDIUM", fixedVersions: ["1.1.0"] })],
      VERSIONS,
    );
    expect(out.options.map((o) => [o.targetVersion, o.semverJump])).toEqual([
      ["1.0.1", "patch"],
      ["1.1.0", "minor"],
      ["2.0.1", "major"],
    ]);
    expect(out.recommended).toMatchObject({ targetVersion: "1.0.1", resolves: ["H1"], remaining: ["M1"] });
    expect(out.options[1]).toMatchObject({ resolves: ["H1", "M1"], remaining: [] });
    expect(out.recommended).toMatchObject({ breakingNotes: null, breakingNotesSource: null });
    expect(out.fixable).toBe(true);
  });

  it("never recommends prereleases or deprecated versions", () => {
    const out = computeFix("1.0.0", [finding({ id: "H", fixedVersions: ["1.1.0-beta.1"] })], [
      v("1.0.0"),
      v("1.1.0-beta.1"),
      v("1.1.0", true),
      v("1.2.0"),
    ]);
    expect(out.recommended?.targetVersion).toBe("1.2.0");
    expect(out.options.every((o) => !o.targetVersion.includes("-"))).toBe(true);
  });

  it("skips targets that do not resolve every High/Critical finding", () => {
    const out = computeFix(
      "1.0.0",
      [finding({ id: "H1", fixedVersions: ["1.0.1"] }), finding({ id: "C1", severity: "CRITICAL", fixedVersions: ["1.2.0"] })],
      VERSIONS,
    );
    expect(out.recommended).toMatchObject({ targetVersion: "1.2.0", semverJump: "minor", resolves: ["H1", "C1"] });
    expect(out.options.map((o) => o.targetVersion)).toEqual(["1.2.0", "2.0.1"]);
  });

  it("no fixed version → fixable false, ID in unfixable, no recommendation", () => {
    const out = computeFix("1.0.0", [finding({ id: "GHSA-nofix", fixedVersions: [] })], VERSIONS);
    expect(out).toMatchObject({ fixable: false, recommended: null, options: [], unfixable: ["GHSA-nofix"] });
  });

  it("transitive findings go to transitiveOnly (not options); unfixable transitive stays unfixable", () => {
    const out = computeFix(
      "1.0.0",
      [
        finding({ id: "T1", relation: "INDIRECT", package: { name: "dep", version: "1.0.0" }, fixedVersions: ["1.0.5"] }),
        finding({ id: "T1", relation: "INDIRECT", package: { name: "dep", version: "1.0.1" }, fixedVersions: ["1.0.5"] }),
        finding({ id: "T2", relation: "DIRECT", package: { name: "dep2", version: "1.0.0" }, fixedVersions: [] }),
      ],
      VERSIONS,
    );
    expect(out.transitiveOnly).toEqual(["T1"]);
    expect(out.unfixable).toEqual(["T2"]);
    expect(out.options).toEqual([]);
  });

  it("versions unavailable → no options rather than guessed ones", () => {
    const out = computeFix("1.0.0", [finding({ id: "H" })], null);
    expect(out).toMatchObject({ recommended: null, options: [], fixable: false });
  });

  it("no findings → nothing to fix", () => {
    expect(computeFix("1.0.0", [], VERSIONS)).toEqual({
      fixable: true,
      recommended: null,
      options: [],
      unfixable: [],
      transitiveOnly: [],
    });
  });
});

// ---------- agent ----------

const tree: ParserOutput = {
  root: { name: "pkg", version: "1.0.0" },
  requestedVersion: "1.0.0",
  nodes: [{ name: "pkg", version: "1.0.0", relation: "SELF", depth: 0 }],
  edges: [],
  truncated: false,
};
const vulns = (findings: Finding[]): VulnerabilityOutput => ({
  findings,
  counts: { CRITICAL: 0, HIGH: findings.length, MEDIUM: 0, LOW: 0, UNKNOWN: 0, malicious: 0 },
  scannedNodes: 1,
});
const VERSIONS_URL = "https://api.deps.dev/v3/systems/npm/packages/pkg";

function fetcherFor(reply: { status?: number; body: unknown } | FetchError): Fetcher & { calls: number } {
  const f = {
    calls: 0,
    sources: [] as SourceRef[],
    async fetch(req: { url: string }): Promise<FetchResponse> {
      f.calls++;
      if (req.url !== VERSIONS_URL) throw new FetchError("missing-fixture", "unexpected", req.url);
      if (reply instanceof FetchError) throw reply;
      const status = reply.status ?? 200;
      const text = JSON.stringify(reply.body);
      const source: SourceRef = { name: sourceNameFor(req.url), url: req.url, fetchedAt: NOW().toISOString() };
      return { url: req.url, status, ok: status < 300, text, source, json: () => JSON.parse(text) };
    },
  };
  return f;
}
const depsDevVersions = (list: PublishedVersion[]) => ({
  versions: list.map((x) => ({ versionKey: { system: "NPM", name: "pkg", version: x.version }, isDeprecated: x.deprecated })),
});

describe("fix agent", () => {
  it("fetches published versions and records the source", async () => {
    const fetcher = fetcherFor({ body: depsDevVersions(VERSIONS) });
    const r = await analyze({ tree, vulnerabilities: vulns([finding({ id: "H" })]) }, { fetcher, now: NOW });
    expect(r.status).toBe("ok");
    expect(r.data?.recommended?.targetVersion).toBe("1.0.1");
    expect(r.sources.map((s) => s.url)).toEqual([VERSIONS_URL]);
  });

  it("makes no call when no direct finding has a fix", async () => {
    const fetcher = fetcherFor({ body: {} });
    const r = await analyze(
      { tree, vulnerabilities: vulns([finding({ id: "T", relation: "INDIRECT", package: { name: "d", version: "1.0.0" } })]) },
      { fetcher, now: NOW },
    );
    expect(fetcher.calls).toBe(0);
    expect(r.status).toBe("ok");
    expect(r.data?.transitiveOnly).toEqual(["T"]);
    expect(r.warnings).toEqual([`Transitive findings: ${TRANSITIVE_NOTE}`]);
  });

  it.each([
    ["HTTP error", { status: 503, body: {} }],
    ["timeout", new FetchError("timeout", "timed out", VERSIONS_URL)],
    ["bad shape", { body: { nope: true } }],
  ])("versions lookup failure (%s) → partial, no options, never throws", async (_label, reply) => {
    const r = await analyze({ tree, vulnerabilities: vulns([finding({ id: "H" })]) }, { fetcher: fetcherFor(reply), now: NOW });
    expect(r.status).toBe("partial");
    expect(r.data).toMatchObject({ recommended: null, options: [] });
    expect(r.warnings).toContain("Published versions unavailable; upgrade options were not computed");
  });
});

describe("fix agent — recorded lodash@4.17.15 (acceptance)", () => {
  it("recommends the lowest stable, non-deprecated version resolving all High findings", async () => {
    const deps = { fetcher: replayFetcher(PIPELINE + "lodash-4.17.15"), now: NOW };
    const parsed = await parse({ name: "lodash", version: "4.17.15" }, deps);
    const scanned = await scan(parsed.data!, deps);
    const r = await analyze({ tree: parsed.data!, vulnerabilities: scanned.data! }, deps);

    expect(r.status).toBe("ok");
    const high = scanned.data!.findings.filter((f) => f.relation === "SELF" && f.severity === "HIGH").map((f) => f.id);
    expect(r.data!.recommended!.resolves).toEqual(expect.arrayContaining(high));
    // Recorded 2026-11-30: GHSA-r5fr-rjxr-66jc (High) is fixed only in 4.18.0, which is deprecated
    // ("Bad release"), so the lowest qualifying target is 4.18.1 — not 4.17.21.
    expect(r.data!.recommended).toMatchObject({ targetVersion: "4.18.1", semverJump: "minor" });
    expect(r.data!.options.map((o) => o.targetVersion)).not.toContain("4.18.0");
  });
});
