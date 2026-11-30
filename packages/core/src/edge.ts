// Entry point for the Cloudflare Worker: everything in index.ts except fixtures.ts (node:fs).
// Keep in sync with index.ts; test/edge.test.ts checks that.
export * from "./contracts.js";
export * from "./fetcher.js";
export { runAgent, type AgentDeps, type AgentContext, type AgentOutcome } from "./agents/shared.js";
export * as parser from "./agents/parser.js";
export type { ParserInput } from "./agents/parser.js";
export * as vulnerability from "./agents/vulnerability.js";
export { cvss3BaseScore } from "./cvss.js";
export * as health from "./agents/health.js";
export type { HealthOptions } from "./agents/health.js";
export { classifyLicense } from "./license.js";
export * as fix from "./agents/fix.js";
export type { FixInput, PublishedVersion } from "./agents/fix.js";
export * as summary from "./agents/summary.js";
export { evaluateRules, confidence, mostSevere, RULE_VERDICT, type RuleInput, type RuleEvaluation } from "./rules.js";
export { thresholds, type Thresholds } from "./thresholds.js";
export {
  applyGuardrails,
  advisoryIds,
  semverStrings,
  spdxIds,
  mentionsVerdict,
  PATCH_NOTE,
  REVIEW_NOTE,
  type GuardCheck,
  type GuardFailure,
  type GuardOptions,
  type GuardResult,
} from "./guardrails.js";
