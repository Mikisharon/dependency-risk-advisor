# Agent 4 — Fix

**Type:** Code + AI · **Input:** `ParserOutput`, `VulnerabilityOutput`, list of published versions · **Output:** `AgentResult<FixOutput>`

## Goal
Answer "can I make this safe, and what will it cost me?"

## Part A — Code (all modes)
1. Split findings into **direct** (on SELF) and **transitive** (on other nodes).
2. For direct findings: candidate targets = published, non-prerelease, non-deprecated versions of the root that are ≥ every `fixedVersions` entry for the finding. Use the `semver` library.
3. Build `options`: for each candidate in ascending order, compute `resolves` / `remaining`. Keep at most 3 options: the smallest patch, the smallest minor, and the smallest major that resolves all High/Critical findings (deduplicate).
4. `recommended` = the smallest jump that resolves all High and Critical direct findings; null if none.
5. Transitive findings: re-running the full graph per candidate is too expensive for v1. Record them in `transitiveOnly` with a note: "Fixed by updating the dependency, or by a newer root version that pulls a fixed one — verify with `npm ls`." In the CLI only (no subrequest limit), optionally check the recommended target's graph via deps.dev and move resolved IDs into `resolves`.
6. `unfixable` = findings with empty `fixedVersions`.
7. `semverJump` computed from current version to target.

## Part B — AI (curated runs only)
Runs through Claude Code with the skill `.claude/skills/fix-explainer/SKILL.md`.
- Input: the recommended option, current version, target version, and the release notes / CHANGELOG text between them (fetched by the CLI from the GitHub releases API or the repo's CHANGELOG.md and saved to `runs/<pkg>/changelog.txt`).
- Output: `breakingNotes` (≤ 80 words) and `breakingNotesSource` (URL).
- Skipped when `semverJump === "patch"` (note: "Patch upgrade; no breaking changes expected under semver").

## Guardrails
- AI never chooses the target version; code does.
- Grounding check: every version string in `breakingNotes` must be one of the published versions; otherwise the note is discarded and replaced with "Review the changelog before upgrading."

## Acceptance tests
- `lodash@4.17.15` → recommended target 4.17.21 or the lowest version resolving all High findings; jump `patch`.
- Package with no fixed version → `fixable: false`, ID in `unfixable`.
- Prerelease versions never recommended.
