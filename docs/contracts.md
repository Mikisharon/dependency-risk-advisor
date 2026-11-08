# Data contracts

All agents exchange these TypeScript types, defined once in `packages/core/src/contracts.ts`. Every agent result is wrapped in `AgentResult<T>` so the UI can show status uniformly and the pipeline can degrade gracefully.

```ts
export type AgentName = "parser" | "vulnerability" | "health" | "fix" | "summary";

export interface AgentResult<T> {
  agent: AgentName;
  status: "ok" | "partial" | "failed";
  startedAt: string;          // ISO timestamp
  durationMs: number;
  data: T | null;             // null only when status === "failed"
  warnings: string[];         // human-readable, shown in the UI lane
  sources: SourceRef[];       // every external call that produced data
}

export interface SourceRef {
  name: "deps.dev" | "osv.dev" | "npm-registry" | "npm-downloads" | "github";
  url: string;
  fetchedAt: string;
}

// ---------- Parser ----------
export interface PackageRef { name: string; version: string; }

export interface DepNode extends PackageRef {
  relation: "SELF" | "DIRECT" | "INDIRECT";
  depth: number;              // 0 for SELF
}

export interface DepEdge { from: number; to: number; requirement: string; } // indices into nodes

export interface ParserOutput {
  root: PackageRef;
  requestedVersion: string | null;   // what the user typed; null = latest
  nodes: DepNode[];
  edges: DepEdge[];
  truncated: boolean;                // true if the tree exceeded the node cap
}

// ---------- Vulnerability ----------
export type Severity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "UNKNOWN";

export interface Finding {
  id: string;                 // OSV ID, e.g. GHSA-xxxx or MAL-2022-xxx
  aliases: string[];          // e.g. CVE IDs
  package: PackageRef;        // the affected node
  relation: DepNode["relation"];
  severity: Severity;
  malicious: boolean;         // true for MAL- records
  summary: string;
  fixedVersions: string[];    // from OSV affected ranges, may be empty
  url: string;                // https://osv.dev/vulnerability/<id>
}

export interface VulnerabilityOutput {
  findings: Finding[];
  counts: Record<Severity, number> & { malicious: number };
  scannedNodes: number;
}

// ---------- Health ----------
export interface HealthSignal<T> {
  value: T | null;            // null = unknown
  source: SourceRef["name"] | null;
}

export interface HealthOutput {
  license: HealthSignal<string>;              // SPDX expression
  licenseRisk: "permissive" | "weak-copyleft" | "strong-copyleft" | "unknown" | "none";
  deprecated: HealthSignal<string>;           // deprecation message, null if not deprecated
  lastReleaseAt: HealthSignal<string>;        // ISO date of latest publish
  monthsSinceRelease: number | null;
  weeklyDownloads: HealthSignal<number>;
  maintainersCount: HealthSignal<number>;
  repo: HealthSignal<string>;                 // github.com/owner/repo
  archived: HealthSignal<boolean>;
  openIssues: HealthSignal<number>;
  lastCommitAt: HealthSignal<string>;
  scorecard: HealthSignal<number>;            // OpenSSF Scorecard 0–10
}

// ---------- Fix ----------
export interface UpgradeOption {
  targetVersion: string;
  resolves: string[];         // finding IDs
  remaining: string[];        // finding IDs not resolved by this target
  semverJump: "patch" | "minor" | "major";
  breakingNotes: string | null;     // AI-written, curated runs only
  breakingNotesSource: string | null; // changelog/release URL the note is based on
}

export interface FixOutput {
  fixable: boolean;
  recommended: UpgradeOption | null;   // smallest jump resolving all High/Critical
  options: UpgradeOption[];
  unfixable: string[];                 // finding IDs with no fixed version
  transitiveOnly: string[];            // findings fixable only by a dependency update upstream
}

// ---------- Summary ----------
export type Verdict = "ADOPT" | "ADOPT_WITH_CONDITIONS" | "AVOID";
export type RuleId = "G1" | "G2" | "G3" | "R1" | "R2" | "R3" | "R4";

export interface SummaryOutput {
  ruleVerdict: Verdict;
  firedRules: RuleId[];
  finalVerdict: Verdict;               // equals ruleVerdict, or a downgrade with reason
  downgradeReason: string | null;
  confidence: "HIGH" | "MEDIUM" | "LOW";
  reasons: { text: string; evidence: string[] }[];   // evidence = finding IDs, signal names, URLs
  recommendedAction: string;
  narrative: string | null;            // AI-written, curated runs only
  aiGenerated: boolean;
}

// ---------- Full run ----------
export interface RunResult {
  schemaVersion: 1;
  mode: "curated" | "live";
  input: { name: string; version: string | null };
  parser: AgentResult<ParserOutput>;
  vulnerability: AgentResult<VulnerabilityOutput>;
  health: AgentResult<HealthOutput>;
  fix: AgentResult<FixOutput>;
  summary: AgentResult<SummaryOutput>;
  generatedAt: string;
  rulesVersion: string;                // e.g. "rules-v3", matches eval/CHANGELOG.md
}
```

## Rules for all agents

1. Never throw out of the pipeline. Catch, set `status: "failed"`, add a warning.
2. Never invent data. Unknown is `null`, never a guess.
3. Record every upstream call in `sources`.
4. Pure functions where possible: `analyze(input, fetcher)` with an injectable `fetcher`, so the eval harness can replay fixtures.
