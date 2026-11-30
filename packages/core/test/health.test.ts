import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { PackageRef, SourceRef } from "../src/contracts.js";
import {
  analyze,
  depsDevLicense,
  latestPublish,
  monthsBetween,
  normalizeRepo,
  npmLicense,
} from "../src/agents/health.js";
import {
  FetchError,
  replayFetcher,
  sourceNameFor,
  type FetchRequest,
  type FetchResponse,
  type Fetcher,
} from "../src/fetcher.js";

const FIXTURES = fileURLToPath(new URL("./fixtures/health/", import.meta.url));
const NOW = () => new Date("2026-11-16T00:00:00.000Z");
const WITH_GITHUB = { githubToken: "test-token" };
const NO_GITHUB = { githubToken: null };

// ---------- fake upstreams ----------

const ROOT: PackageRef = { name: "pkg", version: "1.0.0" };
const URLS = {
  depsDev: "https://api.deps.dev/v3/systems/npm/packages/pkg/versions/1.0.0",
  npm: "https://registry.npmjs.org/pkg",
  downloads: "https://api.npmjs.org/downloads/point/last-week/pkg",
  project: "https://api.deps.dev/v3/projects/github.com%2Fowner%2Fpkg",
  github: "https://api.github.com/repos/owner/pkg",
};

type Reply = { status?: number; body: unknown } | FetchError;

function healthyUpstream(): Record<string, Reply> {
  return {
    [URLS.depsDev]: {
      body: {
        licenses: ["MIT"],
        relatedProjects: [{ projectKey: { id: "github.com/owner/pkg" }, relationType: "SOURCE_REPO" }],
      },
    },
    [URLS.npm]: {
      body: {
        license: "MIT",
        maintainers: [{ name: "a" }, { name: "b" }],
        time: { created: "2020-01-01T00:00:00Z", modified: "2026-11-01T00:00:00Z", "1.0.0": "2026-05-16T00:00:00Z" },
        versions: { "1.0.0": { license: "MIT" } },
      },
    },
    [URLS.downloads]: { body: { downloads: 12345, package: "pkg" } },
    [URLS.project]: { body: { openIssuesCount: 7, scorecard: { overallScore: 6.1 } } },
    [URLS.github]: { body: { archived: false, pushed_at: "2026-11-01T10:00:00Z", open_issues_count: 9 } },
  };
}

function fakeFetcher(routes: Record<string, Reply>): Fetcher & { requests: FetchRequest[] } {
  const requests: FetchRequest[] = [];
  return {
    requests,
    sources: [],
    async fetch(req): Promise<FetchResponse> {
      requests.push(req);
      const reply = routes[req.url];
      if (reply === undefined) throw new FetchError("missing-fixture", `no route ${req.url}`, req.url);
      if (reply instanceof FetchError) throw reply;
      const status = reply.status ?? 200;
      const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
      const source: SourceRef = { name: sourceNameFor(req.url), url: req.url, fetchedAt: NOW().toISOString() };
      return { url: req.url, status, ok: status < 300, text, source, json: () => JSON.parse(text) };
    },
  };
}

async function run(routes: Record<string, Reply>, options = WITH_GITHUB, root = ROOT) {
  const fetcher = fakeFetcher(routes);
  const result = await analyze(root, { fetcher, now: NOW }, options);
  return { result, fetcher };
}

// ---------- recorded fixtures (acceptance tests) ----------

describe("health — recorded fixtures (acceptance tests)", () => {
  const replay = (id: string) => ({ fetcher: replayFetcher(FIXTURES + id), now: NOW });

  it("express → permissive, not deprecated, repo resolved, downloads > 1,000,000", async () => {
    const r = await analyze({ name: "express", version: "5.3.0" }, replay("express"), WITH_GITHUB);

    expect(r.status).toBe("ok");
    expect(r.warnings).toEqual([]);
    const d = r.data!;
    expect(d.licenseRisk).toBe("permissive");
    expect(d.deprecated).toEqual({ value: null, source: "npm-registry" });
    expect(d.repo).toEqual({ value: "github.com/expressjs/express", source: "deps.dev" });
    expect(d.weeklyDownloads.value).toBeGreaterThan(1_000_000);
    expect(d.archived).toEqual({ value: false, source: "github" });
    expect(d.scorecard.source).toBe("deps.dev");
    expect(d.monthsSinceRelease).toBe(1);
    expect(new Set(r.sources.map((s) => s.name))).toEqual(
      new Set(["deps.dev", "npm-registry", "npm-downloads", "github"]),
    );
  });

  it("request (deprecated) → deprecated.value is a non-empty string", async () => {
    const r = await analyze({ name: "request", version: "2.88.2" }, replay("request"), WITH_GITHUB);
    expect(r.data!.deprecated.value).toMatch(/deprecated/);
    expect(r.data!.deprecated.source).toBe("npm-registry");
    expect(r.data!.monthsSinceRelease).toBeGreaterThanOrEqual(24);
  });

  it("@colors/colors → scoped name encoded on every endpoint", async () => {
    const r = await analyze({ name: "@colors/colors", version: "1.6.1" }, replay("colors-scoped"), WITH_GITHUB);
    expect(r.status).toBe("ok");
    expect(r.sources.slice(0, 3).map((s) => s.url)).toEqual([
      "https://api.deps.dev/v3/systems/npm/packages/%40colors%2Fcolors/versions/1.6.1",
      "https://registry.npmjs.org/%40colors%2Fcolors",
      "https://api.npmjs.org/downloads/point/last-week/%40colors%2Fcolors",
    ]);
  });

  it("express without GITHUB_TOKEN → archived null with a warning, not a crash; no GitHub call", async () => {
    const r = await analyze({ name: "express", version: "5.3.0" }, replay("express"), NO_GITHUB);

    expect(r.status).toBe("partial");
    expect(r.data!.archived).toEqual({ value: null, source: null });
    expect(r.data!.lastCommitAt).toEqual({ value: null, source: null });
    expect(r.warnings).toEqual(["GITHUB_TOKEN not set; archived and lastCommitAt were not checked"]);
    expect(r.sources.some((s) => s.name === "github")).toBe(false);
    // everything else still there
    expect(r.data!.licenseRisk).toBe("permissive");
    expect(r.data!.openIssues.value).toBeGreaterThan(0);
  });

  it("replay is byte-identical (determinism)", async () => {
    const once = async () =>
      JSON.stringify(await analyze({ name: "express", version: "5.3.0" }, replay("express"), WITH_GITHUB));
    expect(await once()).toBe(await once());
  });
});

// ---------- happy path with fakes ----------

describe("health — signals", () => {
  it("fills every signal from its primary source", async () => {
    const { result, fetcher } = await run(healthyUpstream());
    expect(result.status).toBe("ok");
    expect(result.data).toEqual({
      license: { value: "MIT", source: "deps.dev" },
      licenseRisk: "permissive",
      deprecated: { value: null, source: "npm-registry" },
      lastReleaseAt: { value: "2026-05-16T00:00:00.000Z", source: "npm-registry" },
      monthsSinceRelease: 6,
      weeklyDownloads: { value: 12345, source: "npm-downloads" },
      maintainersCount: { value: 2, source: "npm-registry" },
      repo: { value: "github.com/owner/pkg", source: "deps.dev" },
      archived: { value: false, source: "github" },
      openIssues: { value: 7, source: "deps.dev" },
      lastCommitAt: { value: "2026-11-01T10:00:00.000Z", source: "github" },
      scorecard: { value: 6.1, source: "deps.dev" },
    });
    const gh = fetcher.requests.find((r) => r.url === URLS.github)!;
    expect(gh.headers?.authorization).toBe("Bearer test-token");
  });

  it("license falls back to npm when deps.dev has none", async () => {
    const routes = healthyUpstream();
    routes[URLS.depsDev] = { body: { licenses: [], relatedProjects: [] } };
    (routes[URLS.npm] as { body: { versions: Record<string, unknown> } }).body.versions["1.0.0"] = {
      license: "GPL-3.0-only",
      repository: { url: "git+https://github.com/owner/pkg.git" },
    };
    const { result } = await run(routes);
    expect(result.data!.license).toEqual({ value: "GPL-3.0-only", source: "npm-registry" });
    expect(result.data!.licenseRisk).toBe("strong-copyleft");
    expect(result.data!.repo).toEqual({ value: "github.com/owner/pkg", source: "npm-registry" });
  });

  it("no license anywhere → value null, source npm-registry, licenseRisk none (R2 input)", async () => {
    const routes = healthyUpstream();
    routes[URLS.depsDev] = { body: { licenses: [], relatedProjects: [] } };
    routes[URLS.npm] = { body: { ...(routes[URLS.npm] as { body: object }).body, license: undefined, versions: { "1.0.0": {} } } };
    const { result } = await run(routes);
    expect(result.data!.license).toEqual({ value: null, source: "npm-registry" });
    expect(result.data!.licenseRisk).toBe("none");
  });

  it("deprecated message is reported (G3 input)", async () => {
    const routes = healthyUpstream();
    (routes[URLS.npm] as { body: { versions: Record<string, unknown> } }).body.versions["1.0.0"] = {
      deprecated: "Use pkg2 instead",
    };
    const { result } = await run(routes);
    expect(result.data!.deprecated).toEqual({ value: "Use pkg2 instead", source: "npm-registry" });
  });

  it("an empty deprecated string means not deprecated (npm un-deprecate)", async () => {
    const routes = healthyUpstream();
    (routes[URLS.npm] as { body: { versions: Record<string, unknown> } }).body.versions["1.0.0"] = { deprecated: "" };
    const { result } = await run(routes);
    expect(result.data!.deprecated).toEqual({ value: null, source: "npm-registry" });
  });

  it("no Scorecard for the project → scorecard null but status still ok", async () => {
    const routes = healthyUpstream();
    routes[URLS.project] = { body: { openIssuesCount: 3 } };
    const { result } = await run(routes);
    expect(result.status).toBe("ok");
    expect(result.data!.scorecard).toEqual({ value: null, source: null });
  });

  it("openIssues falls back to GitHub when the deps.dev project lookup fails", async () => {
    const routes = healthyUpstream();
    routes[URLS.project] = { status: 500, body: "err" };
    const { result } = await run(routes);
    expect(result.status).toBe("partial");
    expect(result.data!.openIssues).toEqual({ value: 9, source: "github" });
    expect(result.data!.scorecard).toEqual({ value: null, source: null });
    expect(result.warnings).toEqual(["deps.dev project lookup returned HTTP 500"]);
  });
});

// ---------- per-signal failure handling ----------

describe("health — failure handling", () => {
  it("npm downloads fails → only weeklyDownloads unknown, partial", async () => {
    const routes = healthyUpstream();
    routes[URLS.downloads] = new FetchError("timeout", "timed out", URLS.downloads);
    const { result } = await run(routes);
    expect(result.status).toBe("partial");
    expect(result.data!.weeklyDownloads).toEqual({ value: null, source: null });
    expect(result.data!.license.value).toBe("MIT");
    expect(result.data!.maintainersCount.value).toBe(2);
    expect(result.warnings).toEqual(["npm downloads timed out"]);
  });

  it("npm registry fails → npm signals unknown; license and repo still from deps.dev", async () => {
    const routes = healthyUpstream();
    routes[URLS.npm] = { status: 503, body: "down" };
    const { result } = await run(routes);
    expect(result.status).toBe("partial");
    const d = result.data!;
    expect(d.deprecated).toEqual({ value: null, source: null });
    expect(d.lastReleaseAt).toEqual({ value: null, source: null });
    expect(d.monthsSinceRelease).toBeNull();
    expect(d.maintainersCount).toEqual({ value: null, source: null });
    expect(d.license).toEqual({ value: "MIT", source: "deps.dev" });
    expect(d.repo.value).toBe("github.com/owner/pkg");
  });

  it("deps.dev and npm both fail → license unknown (not 'none'), repo unknown", async () => {
    const routes = healthyUpstream();
    routes[URLS.depsDev] = new FetchError("network", "reset", URLS.depsDev);
    routes[URLS.npm] = new FetchError("network", "reset", URLS.npm);
    const { result } = await run(routes);
    expect(result.status).toBe("partial");
    expect(result.data!.license).toEqual({ value: null, source: null });
    expect(result.data!.licenseRisk).toBe("unknown");
    expect(result.data!.repo).toEqual({ value: null, source: null });
    expect(result.data!.weeklyDownloads.value).toBe(12345);
  });

  it("every source fails → failed, data null", async () => {
    const down = (url: string) => new FetchError("network", "down", url);
    const { result } = await run({
      [URLS.depsDev]: down(URLS.depsDev),
      [URLS.npm]: down(URLS.npm),
      [URLS.downloads]: down(URLS.downloads),
    });
    expect(result.status).toBe("failed");
    expect(result.data).toBeNull();
    expect(result.warnings).toHaveLength(4); // 3 failures + "repository unknown"
  });

  it("GitHub fails (e.g. rate limit) → archived/lastCommitAt unknown, partial", async () => {
    const routes = healthyUpstream();
    routes[URLS.github] = { status: 403, body: { message: "API rate limit exceeded" } };
    const { result } = await run(routes);
    expect(result.status).toBe("partial");
    expect(result.data!.archived).toEqual({ value: null, source: null });
    expect(result.data!.openIssues).toEqual({ value: 7, source: "deps.dev" });
    expect(result.warnings).toEqual(["GitHub repository lookup returned HTTP 403"]);
  });

  it("no linked repository → repo null (checked), repo signals unknown, partial; no repo calls", async () => {
    const routes = healthyUpstream();
    routes[URLS.depsDev] = { body: { licenses: ["MIT"], relatedProjects: [] } };
    const { result, fetcher } = await run(routes);
    expect(result.status).toBe("partial");
    expect(result.data!.repo).toEqual({ value: null, source: "npm-registry" });
    expect(result.data!.archived).toEqual({ value: null, source: null });
    expect(result.warnings[0]).toMatch(/No source repository linked/);
    expect(fetcher.requests.map((r) => r.url)).toEqual([URLS.depsDev, URLS.npm, URLS.downloads]);
  });

  it("non-GitHub repository → deps.dev project still used, GitHub skipped, partial", async () => {
    const routes = healthyUpstream();
    routes[URLS.depsDev] = {
      body: { licenses: ["MIT"], relatedProjects: [{ projectKey: { id: "gitlab.com/o/r" }, relationType: "SOURCE_REPO" }] },
    };
    routes["https://api.deps.dev/v3/projects/gitlab.com%2Fo%2Fr"] = { body: { openIssuesCount: 1 } };
    const { result, fetcher } = await run(routes);
    expect(result.status).toBe("partial");
    expect(result.data!.openIssues).toEqual({ value: 1, source: "deps.dev" });
    expect(fetcher.requests.some((r) => r.url.includes("api.github.com"))).toBe(false);
    expect(result.warnings[0]).toMatch(/not on github.com/);
  });

  it("version missing from the npm document → deprecated unknown, partial", async () => {
    const routes = healthyUpstream();
    (routes[URLS.npm] as { body: { versions: Record<string, unknown> } }).body.versions = {};
    const { result } = await run(routes);
    expect(result.status).toBe("partial");
    expect(result.data!.deprecated).toEqual({ value: null, source: null });
    expect(result.warnings).toContain("npm registry has no entry for version 1.0.0");
  });

  it("never throws", async () => {
    const f: Fetcher = {
      sources: [],
      fetch: () => {
        throw new Error("boom");
      },
    };
    await expect(analyze(ROOT, { fetcher: f, now: NOW }, WITH_GITHUB)).resolves.toMatchObject({ status: "failed" });
  });
});

// ---------- helpers ----------

describe("normalizeRepo", () => {
  it.each([
    ["git+https://github.com/expressjs/express.git", "github.com/expressjs/express"],
    ["https://github.com/expressjs/express", "github.com/expressjs/express"],
    ["https://GitHub.com/Owner/Repo/tree/main/packages/x", "github.com/Owner/Repo"],
    ["git://github.com/request/request.git", "github.com/request/request"],
    ["git+ssh://git@github.com/o/r.git", "github.com/o/r"],
    ["git@github.com:o/r.git", "github.com/o/r"],
    ["github:o/r", "github.com/o/r"],
    ["gitlab:o/r", "gitlab.com/o/r"],
    ["bitbucket:o/r", "bitbucket.org/o/r"],
    ["o/r", "github.com/o/r"],
    [{ type: "git", url: "https://gitlab.com/o/r.git" }, "gitlab.com/o/r"],
  ])("%j → %s", (raw, expected) => {
    expect(normalizeRepo(raw)).toBe(expected);
  });

  it.each([undefined, null, "", "not a repo", "https://github.com/onlyowner", { type: "git" }])(
    "%j → null",
    (raw) => {
      expect(normalizeRepo(raw)).toBeNull();
    },
  );
});

describe("latestPublish / monthsBetween", () => {
  it("ignores created/modified and non-dates", () => {
    expect(
      latestPublish({
        created: "2030-01-01T00:00:00Z",
        modified: "2030-01-01T00:00:00Z",
        "1.0.0": "2020-01-01T00:00:00Z",
        "2.0.0": "2021-06-01T00:00:00Z",
        unpublished: { time: "2031-01-01" },
        junk: "not a date",
      }),
    ).toBe("2021-06-01T00:00:00.000Z");
    expect(latestPublish(undefined)).toBeNull();
    expect(latestPublish({ created: "2020-01-01T00:00:00Z" })).toBeNull();
  });

  it.each([
    ["2024-11-16T00:00:00Z", 24],
    ["2024-11-16T00:00:01Z", 23], // one second short of 24 months
    ["2024-11-17T00:00:00Z", 23],
    ["2026-10-31T00:00:00Z", 0],
    ["2026-12-01T00:00:00Z", 0], // future → clamped
  ])("%s → %d whole months before 2026-11-16", (from, months) => {
    expect(monthsBetween(from, NOW())).toBe(months);
  });
});

describe("license source helpers", () => {
  it("depsDevLicense joins multiple entries with AND and skips non-standard", () => {
    expect(depsDevLicense(["MIT"])).toBe("MIT");
    expect(depsDevLicense(["MIT", "MIT OR GPL-3.0"])).toBe("MIT AND (MIT OR GPL-3.0)");
    expect(depsDevLicense(["non-standard"])).toBeNull();
    expect(depsDevLicense([])).toBeNull();
    expect(depsDevLicense(undefined)).toBeNull();
  });

  it("npmLicense handles version-level, top-level, object and legacy array forms", () => {
    expect(npmLicense({ versions: { "1": { license: "ISC" } }, license: "MIT" }, "1")).toBe("ISC");
    expect(npmLicense({ versions: { "1": {} }, license: "MIT" }, "1")).toBe("MIT");
    expect(npmLicense({ license: { type: "BSD-2-Clause" } }, "1")).toBe("BSD-2-Clause");
    expect(npmLicense({ licenses: [{ type: "MIT" }, { type: "Apache-2.0" }] }, "1")).toBe("(MIT OR Apache-2.0)");
    expect(npmLicense({}, "1")).toBeNull();
  });
});
