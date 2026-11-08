# PRD — Dependency Risk Advisor

**Owner:** Miki Sharon · **Status:** Draft v1 · **Date:** 2026-11-08

## 1. Problem

Before a developer adds an open-source package, someone should answer "is this safe to depend on?" Today that means checking five places by hand: the vulnerability database, the transitive dependency tree, the repo's maintenance activity, the license, and the upgrade path. Most teams skip it, and incidents such as `event-stream` (malicious transitive dependency), `ua-parser-js` (hijacked release) and `colors` (maintainer sabotage) show the cost.

## 2. Product

A web app where the user enters an **npm package name and optional version** and gets a verdict — **Adopt**, **Adopt with conditions**, or **Avoid** — backed by evidence from five cooperating agents, each visible in the UI as it works.

### Why this is a portfolio piece

It demonstrates the AI PM judgment calls, not only the plumbing:

1. **Where AI belongs and where it doesn't.** Data gathering is deterministic code. AI is used only for explanation and synthesis.
2. **Guardrails.** Hard rules the AI cannot override.
3. **Measured quality.** A labeled evaluation set, a scorecard, and a tuning change log.
4. **Honest limits.** Low-confidence and missing-data states are first-class.

## 3. Users and jobs

| User | Job | Success |
|---|---|---|
| Developer choosing a package | "Should I add this?" | Clear verdict plus the one or two reasons that matter, in under 30 seconds |
| AppSec reviewer | "Is this safe to approve?" | Every claim traceable to a source (advisory ID, repo, registry) |
| Portfolio visitor (hiring manager) | "Can this PM ship AI products?" | Understands the agent design, guardrails and evaluation in under 3 minutes |

## 4. Scope

### In scope (v1)
- Ecosystem: **npm only**.
- Input: package name plus optional exact version (default: latest).
- Two modes:
  - **Curated runs:** 8–10 packages with full AI analysis, pre-generated and replayed.
  - **Live lookup:** any npm package; data agents run live; verdict comes from rules only and is labeled "Rule-based verdict — AI analysis available for curated packages."
- Evaluation page: cases, confusion matrix, score by version, change log.
- "How it works" page: agent diagram, AI vs code split, guardrails.

### Out of scope (v1), possible later
- `package.json` / repo URL audit of a whole project (needs range resolution).
- Other ecosystems (PyPI, Maven).
- Live AI analysis for arbitrary packages (requires paid API usage).
- User accounts, saved history.

## 5. Agents

| # | Agent | Type | Responsibility | Spec |
|---|---|---|---|---|
| 1 | Parser | Code | Resolve the package version and its full dependency tree | `agents/parser.md` |
| 2 | Vulnerability | Code | Find known vulnerabilities and malicious-package records for every node | `agents/vulnerability.md` |
| 3 | Health | Code | Assess maintenance, deprecation, popularity, license | `agents/health.md` |
| 4 | Fix | Code + AI | Compute safe versions (code); explain upgrade impact (AI) | `agents/fix.md` |
| 5 | Summary | Rules + AI | Rule engine sets the verdict floor; AI writes the explanation | `agents/summary.md` |

Data flow: `Parser → (Vulnerability ∥ Health) → Fix → Summary`. Vulnerability and Health run in parallel. All agents read and write the shared contracts in `contracts.md`.

## 6. Verdict rules and guardrails

The rule engine (code) produces the verdict. In curated runs the AI may **downgrade** a verdict (e.g. Adopt → Adopt with conditions) with a stated reason, but may **never upgrade** one. Hard rules:

| ID | Rule | Verdict |
|---|---|---|
| G1 | Any node flagged malicious (OSV `MAL-` record, or an advisory describing malware — see `agents/vulnerability.md`) | Avoid |
| G2 | Direct package has an unfixed Critical or High vulnerability in the requested version, and no fixed version exists | Avoid |
| G3 | Package is deprecated on npm | Avoid (suggest replacement if the deprecation message names one) |
| R1 | Fixed vulnerabilities exist (upgrade resolves them) | Adopt with conditions: upgrade |
| R2 | License is copyleft-strong (AGPL, GPL, SSPL) or missing | Adopt with conditions: legal review |
| R3 | Repo archived, OR (no release in 24+ months AND (open vulnerabilities OR no linked repo)) | Adopt with conditions: maintenance risk |
| R4 | Data missing for 2+ agents | Adopt with conditions, confidence Low |
| — | None of the above | Adopt |

Thresholds are owned by the evaluation process (§9) and recorded in `eval/CHANGELOG.md` whenever they change.

**Grounding guardrail:** every advisory ID, version number and license named in an AI output must appear in the agents' input data. The pipeline rejects outputs that fail this check.

## 7. Architecture

```
GitHub Pages (static React app)
   │  curated: fetch /data/runs/<pkg>@<ver>.json
   │  live:    fetch Worker API, one call per agent
   ▼
Cloudflare Worker (free tier) — backend
   ├─ /api/parse        → deps.dev
   ├─ /api/vulns        → OSV.dev (querybatch + hydrate)
   ├─ /api/health       → npm registry, npm downloads, deps.dev project, GitHub (token as Worker secret)
   ├─ /api/fix          → computed from vuln data (code part only)
   └─ /api/verdict      → rule engine
   Cache: Workers KV, 24h TTL per package version

Local CLI (Miki's laptop)
   ├─ runs the same core agent code against live APIs
   ├─ records fixtures for the evaluation set
   └─ curated runs: Claude Code executes the Fix and Summary skills on runs/<pkg>@<ver>/run.json
      → `npm run publish-runs` copies them to web/public/data/runs/ for the static site
```

### Why a Worker backend
- OSV.dev production CORS support for browsers is not guaranteed, so browser-direct calls are fragile.
- The GitHub token must never reach the browser; unauthenticated GitHub is limited to 60 requests/hour per IP.
- Caching shared across visitors keeps upstream load low.

### Free-tier constraints to design for
- Workers Free: **100,000 requests/day, 10 ms CPU per request, 50 outbound subrequests per request.** Network wait does not count toward CPU time.
- Therefore the **browser orchestrates** the pipeline and calls one Worker endpoint per agent, so no single invocation exceeds 50 subrequests. Large trees are batched (OSV querybatch handles many packages per request; vulnerability hydration is capped per call and paginated).
- KV Free: 1,000 writes/day — write cache only on successful full results.

## 8. UX

1. **Home:** search box, list of curated packages as cards with their verdict badge, "How it works" and "Evaluation" links.
2. **Run view:** five agent lanes that light up as each runs (status, duration, item counts), then the verdict card: badge, confidence, 2–3 key reasons each linked to evidence, recommended action (e.g. "upgrade to 4.17.21").
3. **Evidence tabs:** Dependencies (tree with flagged nodes), Vulnerabilities (table with IDs → osv.dev links), Health (signals with values and thresholds), Fix (upgrade path, breaking-change notes).
4. **Labels:** every AI-written block is labeled "AI-generated"; every rule-based verdict shows which rule fired (G1–R4).
5. **Evaluation page** and **How it works page** as described in §4.

## 9. Evaluation

See `eval/README.md`. Summary:
- 15 labeled cases across categories (healthy, fixable, malicious, sabotage, abandoned, finished-stable, license, deprecated, missing data), 10 tuning + 5 holdout.
- Frozen fixtures per case; rules scored by exact match; AI scored by rubric with an automated grounding check.
- Error costs are asymmetric: a false **Adopt** is a critical failure; a false **Avoid** is a minor one.

### Release bar (v1)
| Metric | Target |
|---|---|
| False Adopt on all cases | 0 |
| Verdict accuracy, tuning set | ≥ 90% |
| Verdict accuracy, holdout set | ≥ 80% |
| AI grounding check | 100% pass |
| AI rubric score (curated runs) | ≥ 4/5 average |

## 10. Non-functional

- Live lookup p50 under 10 s for packages with ≤ 200 transitive dependencies.
- Graceful degradation: any agent failure shows a "data unavailable" state and lowers confidence; the run still completes.
- No user data stored. No API keys in the client bundle.
- Cost: $0 (GitHub Pages, Cloudflare Workers Free, public APIs, Claude Pro for curated AI runs).

## 11. Milestones

| Step | Deliverable | Done when |
|---|---|---|
| 1 | Scope locked | This PRD agreed |
| 2 | PRD + agent specs | Files in repo |
| 3 | Data agents (core lib + CLI) | `cli analyze express` prints a full JSON result |
| 4 | Fix + Summary agents, rule engine, guardrails | Curated run JSON produced via Claude Code skills |
| 5 | Evaluation set + tuning | Scorecard meets release bar |
| 6 | Web UI + Worker | Live lookup and curated replay work locally |
| 7 | Deploy + link from website | Public URL on GitHub Pages, linked from the "AI & Demo project" section |

## 12. Risks

| Risk | Mitigation |
|---|---|
| Upstream API changes or outages | Fixtures for eval; KV cache; per-agent degradation |
| Worker free limits exceeded | Per-agent endpoints, KV cache, batch calls; worst case live mode pauses and curated runs still work |
| AI states unsupported facts | Grounding check rejects output; AI cannot upgrade a verdict |
| Label bias in eval | Labels written before first run; holdout set |
| Old incidents no longer reproducible (versions unpublished) | Fixtures recorded once and kept; case marked "historical" |
