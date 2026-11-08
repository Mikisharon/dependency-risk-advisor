# Agent 5 — Summary

**Type:** Rules + AI · **Input:** all previous outputs · **Output:** `AgentResult<SummaryOutput>`

## Part A — Rule engine (all modes)
Implemented as a pure function `evaluateRules(run, thresholds)` in `packages/core/src/rules.ts`. Thresholds live in `packages/core/src/thresholds.ts` and carry a `rulesVersion` string.

Evaluate every rule from PRD §6; collect all that fire into `firedRules`. Verdict = the most severe verdict among fired rules (AVOID > ADOPT_WITH_CONDITIONS > ADOPT).

```ts
export const thresholds = {
  rulesVersion: "rules-v1",
  staleMonths: 24,
  blockingSeverities: ["CRITICAL", "HIGH"],
  strongCopyleft: true,     // R2 fires for strong-copyleft
  noneLicense: true,        // R2 fires for missing license
  minAgentsForConfidence: 4 // R4: fewer successful agents → LOW confidence
};
```

### Confidence
- HIGH: all 4 data agents `ok`.
- MEDIUM: one agent `partial`, none failed.
- LOW: any agent `failed`, or two or more `partial` (R4).

### Reasons (code)
Generate 1–3 reasons from fired rules, each with evidence references. Templates:
- G1: "Malicious code reported in {pkg}@{ver} ({id})."
- G2: "{n} unfixed {severity} vulnerabilities in this version ({ids})."
- G3: "Deprecated by the maintainer: \"{message}\"."
- R1: "{n} known vulnerabilities are fixed in {target}."
- R2: "License {spdx} may impose obligations on your code."
- R3: "{months} months since the last release{; repo archived}."
- No rules: "No known vulnerabilities, active maintenance, permissive license."

`recommendedAction`: derived from the top fired rule (e.g. "Upgrade to 4.17.21", "Do not install; remove if present", "Get legal review of {spdx}").

## Part B — AI narrative (curated runs only)
Runs through Claude Code with `.claude/skills/summary-agent/SKILL.md`.
- Input: the full `RunResult` JSON with Part A filled in.
- Output: `narrative` (≤ 150 words), optional `finalVerdict` downgrade + `downgradeReason`.

## Guardrails (enforced in code after the AI step)
1. `finalVerdict` may equal `ruleVerdict` or be **more** severe. An upgrade is rejected and reset.
2. Grounding check: extract every token matching `/(GHSA|CVE|MAL|OSV)-[\w-]+/`, every semver string, and every SPDX ID from `narrative`; each must appear in the input. On failure: drop the narrative, set `aiGenerated: false`, log the failure for the eval report.
3. Narrative must mention the verdict word.

## Acceptance tests
- Rule unit tests: one fixture per rule G1–R4, plus "no rules fire".
- Guardrail tests: an AI output that upgrades AVOID → ADOPT is reset; a narrative citing an unknown CVE is dropped.
