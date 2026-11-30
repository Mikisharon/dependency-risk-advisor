// Rule thresholds (docs/agents/summary.md Part A). The ONLY place thresholds live (CLAUDE.md rule 4).
// Changing any value requires bumping `rulesVersion` and adding a line to eval/CHANGELOG.md.

import type { Severity } from "./contracts.js";

export interface Thresholds {
  rulesVersion: string;
  /** R3: months without a release before a package counts as stale. */
  staleMonths: number;
  /** G2: severities that block adoption when a direct finding has no fix. */
  blockingSeverities: Severity[];
  /** R2 fires for strong-copyleft licenses. */
  strongCopyleft: boolean;
  /** R2 fires when no license is declared. */
  noneLicense: boolean;
  /** R4: fewer data agents that did not fail (ok or partial) → LOW confidence. */
  minAgentsForConfidence: number;
  /** R4: this many `partial` data agents → LOW confidence. */
  partialAgentsForLowConfidence: number;
}

export const thresholds: Thresholds = {
  rulesVersion: "rules-v1",
  staleMonths: 24,
  blockingSeverities: ["CRITICAL", "HIGH"],
  strongCopyleft: true,
  noneLicense: true,
  minAgentsForConfidence: 4,
  partialAgentsForLowConfidence: 2,
};
