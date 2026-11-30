// Display copy for verdicts and rules (PRD §6). The rule logic itself lives in packages/core.

import type { RuleId, Verdict } from "@dra/core/edge";

export const VERDICT_LABEL: Record<Verdict, string> = {
  ADOPT: "Adopt",
  ADOPT_WITH_CONDITIONS: "Adopt with conditions",
  AVOID: "Avoid",
};

export const VERDICT_CLASS: Record<Verdict, string> = {
  ADOPT: "v-adopt",
  ADOPT_WITH_CONDITIONS: "v-cond",
  AVOID: "v-avoid",
};

export const RULES: Record<RuleId, { title: string; text: string; verdict: Verdict }> = {
  G1: { title: "Malicious code", text: "Any package in the tree is flagged malicious (OSV MAL- record or an advisory describing malware).", verdict: "AVOID" },
  G2: { title: "Unfixed High/Critical", text: "The package itself has a Critical or High vulnerability with no fixed version.", verdict: "AVOID" },
  G3: { title: "Deprecated", text: "The package is deprecated on npm.", verdict: "AVOID" },
  R1: { title: "Fix available", text: "Known vulnerabilities exist and an upgrade resolves them.", verdict: "ADOPT_WITH_CONDITIONS" },
  R2: { title: "License review", text: "The license is strong copyleft (GPL, AGPL, SSPL) or missing.", verdict: "ADOPT_WITH_CONDITIONS" },
  R3: { title: "Maintenance risk", text: "Repo archived, or no release in 24+ months with open vulnerabilities or no linked repo.", verdict: "ADOPT_WITH_CONDITIONS" },
  R4: { title: "Missing data", text: "An agent failed or two returned partial data, so confidence is low.", verdict: "ADOPT_WITH_CONDITIONS" },
};

export const AGENT_INFO = {
  parser: { n: "01", title: "Parser", kind: "Code", what: "resolves the version and its full dependency tree" },
  vulnerability: { n: "02", title: "Vulnerabilities", kind: "Code", what: "known vulnerabilities and malware for every package" },
  health: { n: "03", title: "Health", kind: "Code", what: "maintenance, deprecation, popularity, license" },
  fix: { n: "04", title: "Fix", kind: "Code + AI", what: "safe upgrade targets; AI explains breaking changes" },
  summary: { n: "05", title: "Verdict", kind: "Rules + AI", what: "rules set the verdict; AI writes the explanation" },
} as const;
