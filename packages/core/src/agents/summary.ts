// Agent 5 — Summary, Part A (rule engine). Spec: docs/agents/summary.md.
// The AI narrative (Part B) runs only for curated runs; here `narrative` is null, `aiGenerated`
// false, and `finalVerdict` equals `ruleVerdict`.

import type { AgentResult, SummaryOutput } from "../contracts.js";
import { evaluateRules, type RuleInput } from "../rules.js";
import { thresholds as defaultThresholds, type Thresholds } from "../thresholds.js";
import { runAgent, type AgentDeps } from "./shared.js";

export function analyze(
  run: RuleInput,
  deps: AgentDeps,
  t: Thresholds = defaultThresholds,
): Promise<AgentResult<SummaryOutput>> {
  return runAgent<SummaryOutput>("summary", deps, async (ctx) => {
    if (!run.parser.data) {
      // Nothing was resolved (e.g. package not found): there is no package to give a verdict on.
      ctx.warnings.push("Skipped: the parser failed, so there is no package to give a verdict on");
      return { status: "failed", data: null };
    }
    const e = evaluateRules(run, t);
    return {
      status: "ok",
      data: {
        ruleVerdict: e.ruleVerdict,
        firedRules: e.firedRules,
        finalVerdict: e.ruleVerdict,
        downgradeReason: null,
        confidence: e.confidence,
        reasons: e.reasons,
        recommendedAction: e.recommendedAction,
        narrative: null,
        aiGenerated: false,
      },
    };
  });
}
