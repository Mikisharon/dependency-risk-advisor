import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseAnalyzeArgs, parseSpec, runAnalyze } from "../src/analyze.js";

const FIXTURES = fileURLToPath(new URL("../../core/test/fixtures/parser/", import.meta.url));

describe("parseSpec", () => {
  it.each([
    ["express", { name: "express", version: null }],
    ["lodash@4.17.15", { name: "lodash", version: "4.17.15" }],
    ["@colors/colors", { name: "@colors/colors", version: null }],
    ["@colors/colors@1.6.0", { name: "@colors/colors", version: "1.6.0" }],
    ["lodash@", { name: "lodash", version: null }],
  ])("%s", (spec, expected) => {
    expect(parseSpec(spec)).toEqual(expected);
  });
});

describe("parseAnalyzeArgs", () => {
  it("parses --only and flags in any order", () => {
    expect(parseAnalyzeArgs(["--only", "parser", "express@5.1.0"])).toEqual({
      name: "express",
      version: "5.1.0",
      only: ["parser"],
      record: null,
      replay: null,
    });
  });

  it("rejects unknown agents, options and missing spec", () => {
    expect(() => parseAnalyzeArgs(["express", "--only", "parsr"])).toThrow(/Unknown agent/);
    expect(() => parseAnalyzeArgs(["express", "--bogus"])).toThrow(/Unknown option/);
    expect(() => parseAnalyzeArgs(["--only", "parser"])).toThrow(/Usage/);
    expect(() => parseAnalyzeArgs(["x", "--record", "a", "--replay", "b"])).toThrow(/cannot be combined/);
  });
});

describe("runAnalyze", () => {
  it("--only parser prints the parser AgentResult (replayed)", async () => {
    const { output, exitCode } = await runAnalyze(["express", "--only", "parser", "--replay", FIXTURES + "express"]);
    expect(exitCode).toBe(0);
    expect(output).toMatchObject({ agent: "parser", status: "ok" });
  });

  it("exits 1 when the agent failed", async () => {
    const { exitCode } = await runAnalyze([
      "zz-no-such-pkg-xq",
      "--only",
      "parser",
      "--replay",
      FIXTURES + "not-found",
    ]);
    expect(exitCode).toBe(1);
  });

  it("refuses agents that are not implemented yet", async () => {
    await expect(runAnalyze(["express", "--only", "health"])).rejects.toThrow(/Not implemented yet: health/);
    await expect(runAnalyze(["express"])).rejects.toThrow(/Not implemented yet/);
  });

  it("skips vulnerability (failed, no network) when the parser failed", async () => {
    const { output, exitCode } = await runAnalyze([
      "zz-no-such-pkg-xq",
      "--only",
      "parser,vulnerability",
      "--replay",
      FIXTURES + "not-found",
    ]);
    expect(exitCode).toBe(1);
    expect(output).toMatchObject({
      parser: { status: "failed" },
      vulnerability: { status: "failed", sources: [], warnings: [expect.stringMatching(/^Skipped/)] },
    });
  });
});
