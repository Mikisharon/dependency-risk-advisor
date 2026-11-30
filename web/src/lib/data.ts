// Static data: curated runs published by `npm run publish-runs` into public/data/runs/ (fetched
// under the Vite base, e.g. /dependency-risk-advisor/data/runs/…), and the
// eval report(s) bundled from eval/results/<rulesVersion>/report.json at build time.

import type { RunResult } from "@dra/core/edge";

const BASE = import.meta.env.BASE_URL;

/** The Worker (API) base URL, fixed at build time from VITE_API_URL. */
export const API_URL: string = (import.meta.env.VITE_API_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");

export interface CuratedEntry {
  name: string;
  version: string;
  path: string;
  finalVerdict: Verdict | null;
  confidence: string | null;
  firedRules: string[];
  aiGenerated: boolean;
  generatedAt: string;
}

export async function loadCuratedIndex(): Promise<CuratedEntry[]> {
  try {
    const res = await fetch(`${BASE}data/runs/index.json`);
    if (!res.ok) return [];
    const list = await res.json();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** Keeps "@" literal: static hosts serve "lodash@4.17.15.json" but not "lodash%404.17.15.json". */
export function dataUrl(path: string): string {
  return `${BASE}data/runs/${path.split("/").map((seg) => encodeURIComponent(seg).replace(/%40/g, "@")).join("/")}`;
}

export async function loadCuratedRun(path: string): Promise<RunResult> {
  const res = await fetch(dataUrl(path));
  // A static host answers a missing file with its HTML fallback page, so check the content too.
  const run = res.ok ? await res.json().catch(() => null) : null;
  if (!run || run.schemaVersion !== 1) throw new Error("Curated run not found");
  return run as RunResult;
}

// ---------- eval report (shape written by packages/cli/src/evaluation.ts) ----------

export type Verdict = "ADOPT" | "ADOPT_WITH_CONDITIONS" | "AVOID";

export interface EvalCase {
  id: string;
  set: "tuning" | "holdout";
  category: string;
  status: "scored" | "pending" | "no-fixtures" | "error";
  expectedVerdict: Verdict;
  actual: { ruleVerdict: Verdict; firedRules: string[]; confidence: string } | null;
  failures: string[];
  pass: boolean;
}

export interface EvalReport {
  rulesVersion: string;
  generatedAt: string;
  set: "all" | "tuning" | "holdout";
  cases: EvalCase[];
  metrics: {
    tuning: { cases: number; scored: number; verdictAccuracy: number | null };
    holdout: { cases: number; scored: number; verdictAccuracy: number | null };
    falseAdopt: string[];
    falseAvoid: string[];
    confusion: Record<Verdict, Record<Verdict, number>>;
  };
  releaseBar: { metric: string; target: string; actual: string; pass: boolean | null }[];
  passed: boolean;
}

const reports = import.meta.glob<EvalReport>("../../../eval/results/*/report.json", { eager: true, import: "default" });

/** All bundled reports, newest rules version first (rules-v10 after rules-v9). */
export function evalReports(): EvalReport[] {
  const num = (v: string) => Number(v.match(/(\d+)$/)?.[1] ?? 0);
  return Object.values(reports).sort((a, b) => num(b.rulesVersion) - num(a.rulesVersion));
}
