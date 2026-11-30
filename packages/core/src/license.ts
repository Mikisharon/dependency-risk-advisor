// License classification for the Health agent (docs/agents/health.md "License classification").
// SPDX expressions: OR → the most permissive option, AND → the most restrictive (WITH keeps the
// base license's class — conservative). Anything that doesn't parse is "unknown", never a guess.

import type { HealthOutput } from "./contracts.js";

export type LicenseRisk = HealthOutput["licenseRisk"];
type Class = Exclude<LicenseRisk, "none">;

// Restrictiveness order used to combine terms: OR takes the minimum, AND the maximum.
// "unknown" sits below strong-copyleft so `GPL-3.0 AND Custom` still reports strong-copyleft (R2).
const RANK: Record<Class, number> = { permissive: 0, "weak-copyleft": 1, unknown: 2, "strong-copyleft": 3 };

const PERMISSIVE = new Set(
  [
    "MIT", "MIT-0", "ISC", "BSD-1-Clause", "BSD-2-Clause", "BSD-3-Clause", "BSD-3-Clause-Clear",
    "Apache-2.0", "0BSD", "Unlicense", "CC0-1.0", "Zlib", "BlueOak-1.0.0", "Python-2.0", "PSF-2.0",
    "WTFPL", "CC-BY-3.0", "CC-BY-4.0", "X11", "Artistic-2.0", "BSL-1.0", "Unicode-DFS-2016", "Unicode-3.0",
  ].map((id) => id.toUpperCase()),
);
const WEAK_PREFIXES = ["LGPL-", "MPL-", "EPL-", "CDDL-"];
const STRONG_PREFIXES = ["GPL-", "AGPL-", "SSPL-"];

/** Class of a single SPDX license ID (no operators). */
export function classifyId(id: string): Class {
  const upper = id.trim().replace(/\+$/, "").toUpperCase();
  if (PERMISSIVE.has(upper)) return "permissive";
  if (WEAK_PREFIXES.some((p) => upper.startsWith(p))) return "weak-copyleft";
  if (STRONG_PREFIXES.some((p) => upper.startsWith(p))) return "strong-copyleft";
  return "unknown";
}

/** Classifies a license string (SPDX expression, or npm's free-form values). */
export function classifyLicense(license: string | null): LicenseRisk {
  if (license === null) return "none";
  const text = license.trim();
  if (text === "" || text.toUpperCase() === "UNLICENSED") return "none";
  if (/^SEE LICEN[SC]E IN\b/i.test(text)) return "unknown";
  const result = parseExpression(text);
  return result ?? "unknown";
}

// ---------- tiny SPDX expression parser ----------
// expr := and ("OR" and)* ; and := atom ("AND" atom)* ; atom := "(" expr ")" | id ["WITH" id]

function parseExpression(text: string): Class | null {
  const tokens = text.match(/\(|\)|[^\s()]+/g) ?? [];
  let pos = 0;
  const peek = () => tokens[pos]?.toUpperCase();

  const atom = (): Class | null => {
    const tok = tokens[pos];
    if (tok === undefined) return null;
    if (tok === "(") {
      pos++;
      const inner = expr();
      if (inner === null || tokens[pos] !== ")") return null;
      pos++;
      return inner;
    }
    if (tok === ")" || ["AND", "OR", "WITH"].includes(tok.toUpperCase())) return null;
    pos++;
    if (peek() === "WITH") {
      pos++;
      const exception = tokens[pos];
      if (exception === undefined || exception === "(" || exception === ")") return null;
      pos++;
    }
    return classifyId(tok);
  };

  const and = (): Class | null => {
    let acc = atom();
    while (acc !== null && peek() === "AND") {
      pos++;
      const next = atom();
      if (next === null) return null;
      acc = RANK[next] > RANK[acc] ? next : acc;
    }
    return acc;
  };

  const expr = (): Class | null => {
    let acc = and();
    while (acc !== null && peek() === "OR") {
      pos++;
      const next = and();
      if (next === null) return null;
      acc = RANK[next] < RANK[acc] ? next : acc;
    }
    return acc;
  };

  const result = expr();
  return result !== null && pos === tokens.length ? result : null;
}
