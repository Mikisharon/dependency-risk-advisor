import { describe, expect, it } from "vitest";
import { classifyId, classifyLicense } from "../src/license.js";

describe("classifyLicense — health.md table", () => {
  it.each([
    ["MIT", "permissive"],
    ["ISC", "permissive"],
    ["BSD-2-Clause", "permissive"],
    ["BSD-3-Clause", "permissive"],
    ["Apache-2.0", "permissive"],
    ["0BSD", "permissive"],
    ["Unlicense", "permissive"],
    ["LGPL-2.1-only", "weak-copyleft"],
    ["LGPL-3.0-or-later", "weak-copyleft"],
    ["MPL-2.0", "weak-copyleft"],
    ["EPL-2.0", "weak-copyleft"],
    ["GPL-2.0-only", "strong-copyleft"],
    ["GPL-3.0", "strong-copyleft"],
    ["GPL-2.0+", "strong-copyleft"],
    ["AGPL-3.0-or-later", "strong-copyleft"],
    ["SSPL-1.0", "strong-copyleft"],
    ["SEE LICENSE IN LICENSE.md", "unknown"],
    ["Custom proprietary terms", "unknown"],
    ["LicenseRef-Acme", "unknown"],
    ["UNLICENSED", "none"],
    ["", "none"],
  ] as const)("%j → %s", (license, expected) => {
    expect(classifyLicense(license)).toBe(expected);
  });

  it("null (no license declared) → none", () => {
    expect(classifyLicense(null)).toBe("none");
  });

  it("is case-insensitive for IDs and operators", () => {
    expect(classifyLicense("mit")).toBe("permissive");
    expect(classifyLicense("mit or gpl-3.0")).toBe("permissive");
  });
});

describe("classifyLicense — SPDX expressions", () => {
  // Acceptance tests from health.md
  it("MIT OR GPL-3.0 → permissive (OR = most permissive)", () => {
    expect(classifyLicense("MIT OR GPL-3.0")).toBe("permissive");
  });
  it("MIT AND GPL-3.0 → strong-copyleft (AND = most restrictive)", () => {
    expect(classifyLicense("MIT AND GPL-3.0")).toBe("strong-copyleft");
  });

  it.each([
    ["(MIT OR Apache-2.0)", "permissive"],
    ["LGPL-2.1 OR GPL-3.0", "weak-copyleft"],
    ["MIT AND LGPL-2.1", "weak-copyleft"],
    ["(MIT OR GPL-3.0) AND MPL-2.0", "weak-copyleft"],
    ["MIT OR (GPL-3.0 AND Apache-2.0)", "permissive"],
    ["GPL-3.0 AND (MIT OR Apache-2.0)", "strong-copyleft"],
    // AND binds tighter than OR: MIT OR (GPL AND AGPL)
    ["MIT OR GPL-3.0 AND AGPL-3.0", "permissive"],
    ["GPL-2.0-only WITH Classpath-exception-2.0", "strong-copyleft"],
    ["MIT AND Custom", "unknown"],
    ["MIT OR Custom", "permissive"],
    ["GPL-3.0 AND Custom", "strong-copyleft"],
  ] as const)("%s → %s", (expr, expected) => {
    expect(classifyLicense(expr)).toBe(expected);
  });

  it.each(["MIT OR", "(MIT", "MIT)", "AND MIT", "MIT WITH", "MIT OR OR ISC", "()"])(
    "malformed %j → unknown, never a guess",
    (expr) => {
      expect(classifyLicense(expr)).toBe("unknown");
    },
  );
});

describe("classifyId", () => {
  it("does not confuse LGPL/AGPL with GPL prefixes", () => {
    expect(classifyId("LGPL-3.0")).toBe("weak-copyleft");
    expect(classifyId("AGPL-3.0")).toBe("strong-copyleft");
  });
});
