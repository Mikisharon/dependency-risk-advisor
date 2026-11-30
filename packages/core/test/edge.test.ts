import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import * as edge from "../src/edge.js";
import * as full from "../src/index.js";

describe("edge entry (Cloudflare Worker)", () => {
  it("exports everything index.ts does except the Node-only fixture fetchers", () => {
    const fixtureOnly = ["replayFetcher", "recordingFetcher", "requestKey", "fixtureFileName"];
    expect(Object.keys(edge).sort()).toEqual(Object.keys(full).filter((k) => !fixtureOnly.includes(k)).sort());
  });

  it("no module reachable from edge.ts imports node:*", async () => {
    const seen = new Set<string>();
    const visit = async (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = await readFile(new URL(file, import.meta.url), "utf8");
      expect(src, file).not.toMatch(/from "node:/);
      for (const m of src.matchAll(/from "(\.{1,2}\/[^"]+)\.js"/g)) {
        await visit(new URL(`${m[1]}.ts`, new URL(file, import.meta.url)).href);
      }
    };
    await visit(new URL("../src/edge.ts", import.meta.url).href);
    expect(seen.size).toBeGreaterThan(10);
  });
});
