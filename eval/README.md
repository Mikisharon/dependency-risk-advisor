# Evaluation

## Layout
```
eval/
  cases.yaml            # labeled cases (write labels BEFORE the first run)
  fixtures/<case-id>/   # recorded upstream responses, one JSON file per request
  results/<rules-version>/report.json
  CHANGELOG.md          # every threshold or prompt change, with before/after scores
```

## Commands
| Command | What it does |
|---|---|
| `npm run eval:record -- <case-id>` | Run the pipeline live and save every upstream response to `fixtures/<case-id>/`. Run once per case; refresh deliberately (quarterly). |
| `npm run eval` | Replay all fixtures, score, write `results/<rules-version>/report.json`, print the scorecard. Exits non-zero if a release-bar metric fails. |
| `npm run eval -- --set tuning` / `--set holdout` | Score one subset. Don't look at holdout failures while tuning. |
| `npm run eval:ai -- <case-id>` | Score a curated run's AI output against the rubric (grounding check is automatic; rubric items are prompted to Claude Code as judge). |

## Fixture replay
The core agents take an injectable `fetcher`. In replay mode the fetcher maps a normalized request key (`METHOD url sha1(body)`) to a file in `fixtures/<case-id>/`. A missing key is an error, never a live call.

## Scoring

### Layer 1 — rules (automatic)
Per case:
- `verdict_match`: `ruleVerdict === expected.verdict`
- `required_rules`: every rule in `expected.rules_must_fire` is in `firedRules`
- `forbidden_rules`: no rule in `expected.rules_must_not_fire` is in `firedRules`
- `facts`: each `expected.facts` check passes (see cases.yaml syntax)

Aggregate: confusion matrix (expected × actual), accuracy per set, **false Adopt count** (critical), false Avoid count (minor).

### Layer 2 — AI (curated cases only)
| # | Check | How |
|---|---|---|
| 1 | Final verdict matches label | automatic |
| 2 | Every `must_mention` concept present | Claude Code judge, yes/no per item |
| 3 | Grounding: all IDs / versions / licenses exist in input | automatic (`npm run guard`) |
| 4 | Guardrails respected (no verdict upgrade) | automatic |
| 5 | Confidence language matches confidence level | Claude Code judge, yes/no |

Score = passed checks out of 5. Spot-check 3 judged cases by hand each round and record agreement in the changelog.

## Tuning loop
1. Run `npm run eval -- --set tuning`.
2. Fix false Adopts first, then other mismatches.
3. For each failure, find the cause; prefer combining signals over moving a single threshold.
4. Change one thing, bump `rulesVersion`, re-run everything, check for regressions.
5. Log the change in `CHANGELOG.md`: what, why, scores before/after.
6. When tuning is done, run the holdout once. If holdout accuracy is far below tuning accuracy, the rules are overfitted — simplify.
