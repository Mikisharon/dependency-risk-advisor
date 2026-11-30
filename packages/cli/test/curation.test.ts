import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FetchError, PATCH_NOTE, sourceNameFor, type FetchResponse, type Fetcher, type RunResult } from "@dra/core";
import { buildChangelog, parseCurateArgs, releasesInRange, runCurate } from "../src/curate.js";
import { runGuard } from "../src/guard.js";
import { runPublish } from "../src/publish.js";

const PIPELINE = fileURLToPath(new URL("../../core/test/fixtures/pipeline/", import.meta.url));
const LODASH_VERSIONS_URL = "https://api.deps.dev/v3/systems/npm/packages/lodash";

/** Fake fetcher: url → body (string = raw text). Anything else is a missing fixture. */
function fake(routes: Record<string, unknown>): Fetcher & { urls: string[] } {
  const f = {
    urls: [] as string[],
    sources: [],
    async fetch(req: { url: string }): Promise<FetchResponse> {
      f.urls.push(req.url);
      if (!(req.url in routes)) throw new FetchError("missing-fixture", "no route", req.url);
      const body = routes[req.url];
      const text = typeof body === "string" ? body : JSON.stringify(body);
      const source = { name: sourceNameFor(req.url), url: req.url, fetchedAt: "2026-11-30T00:00:00.000Z" };
      return { url: req.url, status: 200, ok: true, text, source, json: () => JSON.parse(text) };
    },
  };
  return f;
}
const lodashVersions = fake({
  [LODASH_VERSIONS_URL]: {
    versions: ["4.17.15", "4.17.21", "4.18.0", "4.18.1"].map((version) => ({ versionKey: { version } })),
  },
});

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "dra-curation-"));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const curateLodash = (...extra: string[]) =>
  runCurate(["lodash@4.17.15", "--out", join(tmp, "runs"), "--replay", PIPELINE + "lodash-4.17.15", ...extra]);
const lodashRunPath = () => join(tmp, "runs", "lodash@4.17.15", "run.json");
const readJson = async (p: string) => JSON.parse(await readFile(p, "utf8"));

describe("curate", () => {
  it("parses args", () => {
    expect(parseCurateArgs(["@colors/colors@1.6.0", "--force"])).toMatchObject({
      name: "@colors/colors",
      version: "1.6.0",
      out: "runs",
      force: true,
    });
    expect(() => parseCurateArgs([])).toThrow(/Usage/);
  });

  it("writes runs/<pkg>@<ver>/run.json (mode curated, no AI yet) and changelog.txt", async () => {
    const { exitCode, report } = await curateLodash();
    expect(exitCode).toBe(0);
    expect(report).toMatch(/ADOPT_WITH_CONDITIONS \[R1\]/);
    const run: RunResult = await readJson(lodashRunPath());
    expect(run).toMatchObject({ mode: "curated", schemaVersion: 1, input: { name: "lodash", version: "4.17.15" } });
    expect(run.summary.data).toMatchObject({ narrative: null, aiGenerated: false });
    // Replay has no recorded GitHub responses, so there is no token and no GitHub call.
    expect(await readFile(join(tmp, "runs", "lodash@4.17.15", "changelog.txt"), "utf8")).toBe(
      "lodash 4.17.15 → 4.18.1: changelog unavailable (GITHUB_TOKEN not set).\n",
    );
  });

  it("refuses to overwrite a run (it may hold AI output) without --force", async () => {
    await curateLodash();
    await expect(curateLodash()).rejects.toThrow(/already exists/);
    await expect(curateLodash("--force")).resolves.toMatchObject({ exitCode: 0 });
  });

  it("writes nothing when the package does not exist", async () => {
    const r = await runCurate([
      "zz-no-such-pkg-xq",
      "--out",
      join(tmp, "runs"),
      "--replay",
      fileURLToPath(new URL("../../core/test/fixtures/parser/not-found", import.meta.url)),
    ]);
    expect(r.exitCode).toBe(1);
    expect(existsSync(join(tmp, "runs"))).toBe(false);
  });
});

describe("changelog", () => {
  const RELEASES = "https://api.github.com/repos/lodash/lodash/releases?per_page=100";
  const run = (jump: "patch" | "minor", repo = "github.com/lodash/lodash") =>
    ({
      parser: { data: { root: { name: "lodash", version: "4.17.15" } } },
      health: { data: { repo: { value: repo, source: "deps.dev" } } },
      fix: { data: { recommended: { targetVersion: "4.18.1", semverJump: jump } } },
    }) as unknown as RunResult;

  it("releasesInRange keeps (current, target], handles v-tags and monorepo tags, sorts", () => {
    const body = [
      { tag_name: "v4.18.1", body: "b", html_url: "u1" },
      { tag_name: "4.17.15", body: "old" },
      { tag_name: "lodash@4.17.21", body: "a" },
      { tag_name: "other@4.18.0", body: "x" },
      { tag_name: "v5.0.0", body: "future" },
      { tag_name: "v4.18.0", body: "draft", draft: true },
    ];
    expect(releasesInRange(body, "lodash", "4.17.15", "4.18.1").map((r) => r.tag)).toEqual(["lodash@4.17.21", "v4.18.1"]);
  });

  it("uses GitHub releases in range when there are any", async () => {
    const f = fake({ [RELEASES]: [{ tag_name: "4.18.1", body: "Fix template imports", html_url: "https://gh/rel" }] });
    const text = await buildChangelog(run("minor"), f, "token");
    expect(text).toContain("## 4.18.1");
    expect(text).toContain("Source: https://gh/rel");
    expect(text).toContain("Fix template imports");
  });

  it("falls back to a changelog file in the repo", async () => {
    const f = fake({
      [RELEASES]: [],
      "https://api.github.com/repos/lodash/lodash/contents/CHANGELOG.md": "# Changelog\n## 4.18.1\n- stuff",
    });
    const text = await buildChangelog(run("minor"), f, "token");
    expect(text).toContain("Source: https://github.com/lodash/lodash/blob/HEAD/CHANGELOG.md");
    expect(text).toContain("## 4.18.1");
  });

  it("never calls GitHub for patches, non-GitHub repos, or without a token", async () => {
    const f = fake({});
    expect(await buildChangelog(run("patch"), f, "token")).toContain(PATCH_NOTE);
    expect(await buildChangelog(run("minor", "gitlab.com/o/r"), f, "token")).toMatch(/no GitHub repository/);
    expect(await buildChangelog(run("minor"), f, null)).toMatch(/GITHUB_TOKEN not set/);
    expect(f.urls).toEqual([]);
  });

  it("says so when nothing is found", async () => {
    expect(await buildChangelog(run("minor"), fake({}), "token")).toMatch(/changelog unavailable \(no GitHub releases/);
  });
});

describe("guard command", () => {
  it("passes a clean curated run and leaves the file unchanged", async () => {
    await curateLodash();
    const before = await readFile(lodashRunPath(), "utf8");
    expect(await runGuard([lodashRunPath()], { fetcher: fake({}) })).toMatchObject({ exitCode: 0 });
    expect(await readFile(lodashRunPath(), "utf8")).toBe(before);
  });

  it("resets a verdict upgrade, writes the correction, exits 1", async () => {
    await curateLodash();
    const run: RunResult = await readJson(lodashRunPath());
    Object.assign(run.summary.data!, { finalVerdict: "ADOPT", narrative: "Adopt lodash.", aiGenerated: true });
    await writeFile(lodashRunPath(), JSON.stringify(run));

    const { exitCode, report } = await runGuard([lodashRunPath()], { fetcher: fake({}) });
    expect(exitCode).toBe(1);
    expect(report).toMatch(/summary\/verdict-upgrade/);
    const fixed: RunResult = await readJson(lodashRunPath());
    expect(fixed.summary.data).toMatchObject({ finalVerdict: "ADOPT_WITH_CONDITIONS", narrative: null, aiGenerated: false });
  });

  it("drops a narrative citing an unknown CVE; --check reports without writing", async () => {
    await curateLodash();
    const run: RunResult = await readJson(lodashRunPath());
    Object.assign(run.summary.data!, {
      narrative: "Adopt with conditions: upgrade to 4.18.1 to fix CVE-2099-0001.",
      aiGenerated: true,
    });
    await writeFile(lodashRunPath(), JSON.stringify(run));
    const before = await readFile(lodashRunPath(), "utf8");

    const checked = await runGuard([lodashRunPath(), "--check"], { fetcher: fake({}) });
    expect(checked.exitCode).toBe(1);
    expect(checked.report).toMatch(/CVE-2099-0001/);
    expect(await readFile(lodashRunPath(), "utf8")).toBe(before);

    await runGuard([lodashRunPath()], { fetcher: fake({}) });
    expect((await readJson(lodashRunPath())).summary.data.narrative).toBeNull();
  });

  it("checks breakingNotes against published versions (fetched only when needed)", async () => {
    await curateLodash();
    const run: RunResult = await readJson(lodashRunPath());
    run.fix.data!.recommended!.breakingNotes = "4.18.1 drops nothing; 4.99.0 will.";
    await writeFile(lodashRunPath(), JSON.stringify(run));
    const { exitCode, report } = await runGuard([lodashRunPath()], { fetcher: lodashVersions });
    expect(exitCode).toBe(1);
    expect(report).toMatch(/fix\/fix-grounding.*4\.99\.0/);
  });
});

describe("publish-runs", () => {
  const to = () => join(tmp, "web", "data", "runs");
  const publish = () => runPublish(["--from", join(tmp, "runs"), "--to", to()], { fetcher: fake({}) });

  it("publishes curated runs that pass the guardrails, with an index", async () => {
    await curateLodash();
    const { exitCode, report } = await publish();
    expect(exitCode).toBe(0);
    expect(report).toMatch(/Published 1 run/);
    expect(await readJson(join(to(), "lodash@4.17.15.json"))).toEqual(await readJson(lodashRunPath()));
    expect(await readJson(join(to(), "index.json"))).toEqual([
      expect.objectContaining({
        name: "lodash",
        version: "4.17.15",
        path: "lodash@4.17.15.json",
        finalVerdict: "ADOPT_WITH_CONDITIONS",
        firedRules: ["R1"],
        aiGenerated: false,
      }),
    ]);
  });

  it("refuses a run that fails the guardrails, keeping its previous copy", async () => {
    await curateLodash();
    await publish();
    const published = await readFile(join(to(), "lodash@4.17.15.json"), "utf8");

    const run: RunResult = await readJson(lodashRunPath());
    run.summary.data!.finalVerdict = "ADOPT";
    await writeFile(lodashRunPath(), JSON.stringify(run));
    const { exitCode, report } = await publish();
    expect(exitCode).toBe(1);
    expect(report).toMatch(/✗ lodash@4\.17\.15: guardrails failed/);
    expect(await readFile(join(to(), "lodash@4.17.15.json"), "utf8")).toBe(published);
    expect(await readJson(join(to(), "index.json"))).toEqual([]);
  });

  it("removes published runs whose source run is gone", async () => {
    await curateLodash();
    await publish();
    await rm(join(tmp, "runs", "lodash@4.17.15"), { recursive: true });
    const { report } = await publish();
    expect(report).toMatch(/removed lodash@4\.17\.15\.json/);
    expect(existsSync(join(to(), "lodash@4.17.15.json"))).toBe(false);
  });
});
