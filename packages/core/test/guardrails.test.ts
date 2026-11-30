import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import type { RunResult } from "../src/contracts.js";
import { analyze as fixAgent } from "../src/agents/fix.js";
import { analyze as healthAgent } from "../src/agents/health.js";
import { analyze as parse } from "../src/agents/parser.js";
import { analyze as summaryAgent } from "../src/agents/summary.js";
import { analyze as scan } from "../src/agents/vulnerability.js";
import { replayFetcher } from "../src/fetcher.js";
import {
  advisoryIds,
  applyGuardrails,
  mentionsVerdict,
  PATCH_NOTE,
  REVIEW_NOTE,
  semverStrings,
  spdxIds,
} from "../src/guardrails.js";
import { thresholds } from "../src/thresholds.js";

const PIPELINE = fileURLToPath(new URL("./fixtures/pipeline/", import.meta.url));
const NOW = () => new Date("2026-11-30T00:00:00.000Z");

/** Replays a recorded pipeline into a curated RunResult (Part A only). */
async function recordedRun(name: string, version: string): Promise<RunResult> {
  const deps = { fetcher: replayFetcher(`${PIPELINE}${name}-${version}`), now: NOW };
  const parser = await parse({ name, version }, deps);
  const [vulnerability, health] = await Promise.all([
    scan(parser.data!, deps),
    healthAgent(parser.data!.root, deps, { githubToken: null }),
  ]);
  const fix = await fixAgent({ tree: parser.data!, vulnerabilities: vulnerability.data! }, deps);
  const summary = await summaryAgent({ parser, vulnerability, health, fix }, deps);
  return {
    schemaVersion: 1,
    mode: "curated",
    input: { name, version },
    parser,
    vulnerability,
    health,
    fix,
    summary,
    generatedAt: NOW().toISOString(),
    rulesVersion: thresholds.rulesVersion,
  };
}

let request: RunResult; // AVOID (G3)
let lodash: RunResult; // ADOPT_WITH_CONDITIONS (R1), recommended 4.18.1 (minor)
const LODASH_VERSIONS = ["4.17.15", "4.17.21", "4.17.23", "4.18.0", "4.18.1"];

beforeAll(async () => {
  request = await recordedRun("request", "2.88.2");
  lodash = await recordedRun("lodash", "4.17.15");
  expect(request.summary.data!.ruleVerdict).toBe("AVOID");
  expect(lodash.summary.data!.ruleVerdict).toBe("ADOPT_WITH_CONDITIONS");
});

/** Simulates the summary-agent skill editing the run. */
function withAi(run: RunResult, ai: Partial<NonNullable<RunResult["summary"]["data"]>>): RunResult {
  const copy = structuredClone(run);
  Object.assign(copy.summary.data!, { aiGenerated: true, ...ai });
  return copy;
}

const guard = (run: RunResult, publishedVersions: string[] | null = LODASH_VERSIONS) =>
  applyGuardrails(run, { publishedVersions });

// ---------- acceptance tests (summary.md) ----------

describe("guardrails — acceptance", () => {
  it("an AI output that upgrades AVOID → ADOPT is reset", () => {
    const ai = withAi(request, {
      finalVerdict: "ADOPT",
      narrative: "Adopt request@2.88.2; the deprecation is cosmetic and the package is stable.",
    });
    const { run, failures } = guard(ai);

    expect(run.summary.data).toMatchObject({ ruleVerdict: "AVOID", finalVerdict: "AVOID", downgradeReason: null });
    expect(failures.map((f) => f.check)).toContain("verdict-upgrade");
    // The narrative argued for ADOPT, so it no longer names the (reset) verdict and is dropped too.
    expect(failures.map((f) => f.check)).toContain("verdict-word");
    expect(run.summary.data).toMatchObject({ narrative: null, aiGenerated: false });
    expect(run.summary.warnings).toContainEqual(expect.stringMatching(/^Guardrail: finalVerdict ADOPT is less severe/));
  });

  it("a narrative citing an unknown CVE is dropped", () => {
    const ai = withAi(lodash, {
      narrative:
        "ADOPT WITH CONDITIONS: upgrade to 4.18.1, which fixes GHSA-35jh-r3h4-6jhm and CVE-2099-99999.",
    });
    const { run, failures } = guard(ai);

    expect(failures).toEqual([
      { check: "summary-grounding", agent: "summary", message: "Narrative dropped: not found in the input: CVE-2099-99999" },
    ]);
    expect(run.summary.data).toMatchObject({ narrative: null, aiGenerated: false });
    expect(run.summary.data!.finalVerdict).toBe("ADOPT_WITH_CONDITIONS");
  });
});

// ---------- summary guardrails ----------

describe("guardrails — summary", () => {
  const good =
    "Adopt with conditions. lodash@4.17.15 has High advisories such as GHSA-35jh-r3h4-6jhm (CVE-2021-23337); " +
    "upgrade to 4.18.1, which resolves all five. License MIT.";

  it("a grounded narrative naming the verdict passes unchanged", () => {
    const ai = withAi(lodash, { narrative: good });
    const { run, failures } = guard(ai);
    expect(failures).toEqual([]);
    expect(run).toEqual(ai);
  });

  it("does not mutate its input", () => {
    const ai = withAi(request, { finalVerdict: "ADOPT" });
    const before = structuredClone(ai);
    guard(ai);
    expect(ai).toEqual(before);
  });

  it("drops a narrative citing a version or SPDX license not in the input", () => {
    const badVersion = guard(withAi(lodash, { narrative: good.replace("4.18.1", "4.19.0") }));
    expect(badVersion.failures[0]).toMatchObject({ check: "summary-grounding", message: expect.stringContaining("4.19.0") });

    const badLicense = guard(withAi(lodash, { narrative: `${good} Unlike GPL-3.0-only projects.` }));
    expect(badLicense.failures[0]).toMatchObject({ check: "summary-grounding", message: expect.stringContaining("GPL-3.0-only") });
  });

  it("drops a narrative that does not name the verdict", () => {
    const { run, failures } = guard(withAi(lodash, { narrative: "Upgrade to 4.18.1 to resolve the advisories." }));
    expect(failures.map((f) => f.check)).toEqual(["verdict-word"]);
    expect(run.summary.data!.narrative).toBeNull();
  });

  it("'adopt with conditions' does not count as naming plain ADOPT", () => {
    expect(mentionsVerdict("We recommend: adopt with conditions.", "ADOPT")).toBe(false);
    expect(mentionsVerdict("Adopt it.", "ADOPT")).toBe(true);
    expect(mentionsVerdict("ADOPT_WITH_CONDITIONS", "ADOPT_WITH_CONDITIONS")).toBe(true);
  });

  it("a downgrade with a reason is kept; without a reason it is reset", () => {
    const kept = guard(
      withAi(lodash, {
        finalVerdict: "AVOID",
        downgradeReason: "Template code injection is reachable from user input in typical use.",
        narrative: "Avoid lodash@4.17.15 as is: GHSA-35jh-r3h4-6jhm allows code injection. Upgrade to 4.18.1.",
      }),
    );
    expect(kept.failures).toEqual([]);
    expect(kept.run.summary.data!.finalVerdict).toBe("AVOID");

    const reset = guard(withAi(lodash, { finalVerdict: "AVOID", downgradeReason: " " }));
    expect(reset.failures.map((f) => f.check)).toEqual(["downgrade-reason"]);
    expect(reset.run.summary.data!.finalVerdict).toBe("ADOPT_WITH_CONDITIONS");
  });

  it("restores rule-engine fields the AI step edited (so an upgrade can't hide there)", () => {
    const ai = withAi(request, { ruleVerdict: "ADOPT", finalVerdict: "ADOPT", firedRules: [] });
    const { run, failures } = guard(ai);
    expect(failures.map((f) => f.check)).toEqual(["rule-engine", "verdict-upgrade"]);
    expect(run.summary.data).toMatchObject({ ruleVerdict: "AVOID", finalVerdict: "AVOID", firedRules: ["G3", "R1", "R3"] });
  });

  it("refuses a run made with different rules", () => {
    const { failures } = guard({ ...lodash, rulesVersion: "rules-v0" });
    expect(failures.map((f) => f.check)).toEqual(["rules-version"]);
  });

  it("its own warnings never ground a rejected token on the next run", () => {
    const bad = withAi(lodash, { narrative: `${good} See CVE-2099-99999.` });
    const first = guard(bad);
    expect(first.failures).toHaveLength(1);
    const retried = structuredClone(first.run);
    Object.assign(retried.summary.data!, { narrative: bad.summary.data!.narrative, aiGenerated: true });
    expect(guard(retried).failures.map((f) => f.check)).toEqual(["summary-grounding"]);
    expect(guard(retried).run.summary.warnings.filter((w) => w.startsWith("Guardrail:"))).toHaveLength(1);
  });

  it("aiGenerated is false whenever there is no narrative", () => {
    const { run, failures } = guard(withAi(lodash, { narrative: null }));
    expect(failures).toEqual([]);
    expect(run.summary.data!.aiGenerated).toBe(false);
  });
});

// ---------- fix guardrails ----------

describe("guardrails — fix (breakingNotes)", () => {
  const withNotes = (run: RunResult, notes: string, jump?: "patch") => {
    const copy = structuredClone(run);
    for (const o of [copy.fix.data!.recommended!, ...copy.fix.data!.options]) {
      o.breakingNotes = notes;
      o.breakingNotesSource = "https://github.com/lodash/lodash/releases";
      if (jump) o.semverJump = jump;
    }
    return copy;
  };

  it("keeps notes whose versions are all published", () => {
    const { failures } = guard(withNotes(lodash, "4.18.0 was deprecated; 4.18.1 changes _.template imports handling."));
    expect(failures).toEqual([]);
  });

  it("replaces notes citing an unpublished version", () => {
    const { run, failures } = guard(withNotes(lodash, "Since 4.18.5 the template API changed."));
    expect(failures.map((f) => f.check)).toEqual(["fix-grounding"]);
    expect(run.fix.data!.recommended).toMatchObject({ breakingNotes: REVIEW_NOTE, breakingNotesSource: null });
    expect(run.fix.warnings).toContainEqual(expect.stringMatching(/^Guardrail: .*4\.18\.5/));
  });

  it("cannot verify without the published-version list, and changes nothing", () => {
    const input = withNotes(lodash, "Since 4.18.1 the template API changed.");
    const { run, failures } = guard(input, null);
    expect(failures.map((f) => f.check)).toEqual(["fix-grounding"]);
    expect(run.fix.data).toEqual(input.fix.data);
  });

  it("patch upgrades always carry the standard note", () => {
    const { run, failures } = guard(withNotes(lodash, "Lots of breaking changes!", "patch"));
    expect(failures.map((f) => f.check)).toEqual(["fix-patch-note"]);
    expect(run.fix.data!.recommended!.breakingNotes).toBe(PATCH_NOTE);
  });
});

describe("token extraction", () => {
  it("advisory IDs", () => {
    expect(advisoryIds("See GHSA-35jh-r3h4-6jhm, CVE-2021-23337 and MAL-2022-1.")).toEqual([
      "GHSA-35jh-r3h4-6jhm",
      "CVE-2021-23337",
      "MAL-2022-1",
    ]);
  });

  it("semver strings in prose (incl. v-prefix, pkg@ver, prerelease) but not inside IDs or dates", () => {
    expect(semverStrings("Upgrade to v4.18.1 or lodash@4.17.21; colors 1.4.44-liberty-2. Node 18.")).toEqual([
      "4.18.1",
      "4.17.21",
      "1.4.44-liberty-2",
    ]);
    expect(semverStrings("Published 2026-04-01 as CVE-2021-23337.")).toEqual([]);
  });

  it("SPDX IDs", () => {
    expect(spdxIds("Licensed MIT, not GPL-3.0-only or Apache-2.0. The MIT license.")).toEqual([
      "MIT",
      "GPL-3.0-only",
      "Apache-2.0",
    ]);
    expect(spdxIds("General Public License, mit, permissive")).toEqual([]);
  });
});
