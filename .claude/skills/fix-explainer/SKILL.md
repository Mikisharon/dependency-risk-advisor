---
name: fix-explainer
description: Explain the breaking-change impact of an npm upgrade for a Dependency Risk Advisor curated run. Use when asked to fill breakingNotes for a run in runs/.
---

# Fix explainer

You write the `breakingNotes` field for one upgrade recommendation.

## Inputs (files)
- `runs/<pkg>@<ver>/run.json` — the RunResult. Read `fix.data.recommended`.
- `runs/<pkg>@<ver>/changelog.txt` — release notes between the current and target version.

## Do
1. If `semverJump` is `patch`, write: "Patch upgrade; no breaking changes expected under semver." and stop.
2. Read only the changelog sections for versions after the current version up to and including the target.
3. List concrete breaking changes: removed or renamed APIs, changed defaults, dropped Node.js versions, changed peer dependencies.
4. Write at most 80 words, plain language, most impactful change first.
5. Set `breakingNotesSource` to the changelog or release URL you used.

## Do not
- Do not change `targetVersion` or any other field.
- Do not mention versions, APIs or behaviors that are not in the changelog text.
- Do not speculate. If the changelog does not cover the range, write: "Changelog does not document this range; review before upgrading."

## Output
Update only `fix.data.recommended.breakingNotes` and `fix.data.recommended.breakingNotesSource` in `run.json`, then run `npm run guard -- runs/<pkg>@<ver>/run.json` and fix any reported grounding failure.
