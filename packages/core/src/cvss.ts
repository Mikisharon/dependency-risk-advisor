// CVSS v3.x base score from a vector string (FIRST CVSS v3.1 specification, section 7).
// OSV `severity[].score` holds the vector (e.g. "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H"),
// not a number, so the score has to be computed. Returns null for anything that isn't a complete,
// valid v3 vector — unknown is null, never a guess.

const AV: Record<string, number> = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 };
const AC: Record<string, number> = { L: 0.77, H: 0.44 };
const PR_UNCHANGED: Record<string, number> = { N: 0.85, L: 0.62, H: 0.27 };
const PR_CHANGED: Record<string, number> = { N: 0.85, L: 0.68, H: 0.5 };
const UI: Record<string, number> = { N: 0.85, R: 0.62 };
const CIA: Record<string, number> = { H: 0.56, L: 0.22, N: 0 };
const SCOPE = new Set(["U", "C"]);

/** CVSS v3.1 Roundup: smallest number with one decimal ≥ input, robust to float error. */
function roundUp(value: number): number {
  const int = Math.round(value * 100_000);
  return int % 10_000 === 0 ? int / 100_000 : (Math.floor(int / 10_000) + 1) / 10;
}

export function cvss3BaseScore(vector: string): number | null {
  const parts = vector.trim().split("/");
  const prefix = parts.shift();
  if (prefix !== "CVSS:3.0" && prefix !== "CVSS:3.1") return null;

  const m: Record<string, string> = {};
  for (const part of parts) {
    const [key, val, extra] = part.split(":");
    if (!key || val === undefined || extra !== undefined) return null;
    if (key in m) return null; // duplicate metric = malformed
    m[key] = val;
  }

  const scope = m.S;
  if (scope === undefined || !SCOPE.has(scope)) return null;
  const changed = scope === "C";
  const av = AV[m.AV ?? ""];
  const ac = AC[m.AC ?? ""];
  const pr = (changed ? PR_CHANGED : PR_UNCHANGED)[m.PR ?? ""];
  const ui = UI[m.UI ?? ""];
  const c = CIA[m.C ?? ""];
  const i = CIA[m.I ?? ""];
  const a = CIA[m.A ?? ""];
  if ([av, ac, pr, ui, c, i, a].some((x) => x === undefined)) return null;

  const iss = 1 - (1 - c!) * (1 - i!) * (1 - a!);
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15) : 6.42 * iss;
  if (impact <= 0) return 0;
  const exploitability = 8.22 * av! * ac! * pr! * ui!;
  return changed
    ? roundUp(Math.min(1.08 * (impact + exploitability), 10))
    : roundUp(Math.min(impact + exploitability, 10));
}
