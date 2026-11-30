# Build plan

Each step lists the prompt to give Claude Code and how you verify it yourself. Do them in order; commit after each.

---

## Step 3a — Scaffold and contracts
**Prompt:**
> Read CLAUDE.md, docs/PRD.md and docs/contracts.md. Set up the npm workspaces monorepo described in CLAUDE.md with TypeScript and Vitest. Implement `packages/core/src/contracts.ts` exactly as in contracts.md, and `fetcher.ts` with two implementations: `liveFetcher` (real fetch, 10 s timeout, records each call as a SourceRef) and `replayFetcher(dir)` (reads recorded responses; missing key = error). Add a `recordingFetcher(dir)` that wraps live and saves responses. Don't implement agents yet.

**Verify:** `npm test` passes; `npm run build` compiles all packages.

## Step 3b — Parser agent
**Prompt:**
> Implement the Parser agent per docs/agents/parser.md, with unit tests against fixtures. Add CLI command `npm run analyze -- <name>[@version] --only parser` that prints the AgentResult JSON.

**Verify:** `npm run analyze -- express --only parser` shows a tree; `npm run analyze -- @colors/colors --only parser` works.

## Step 3c — Vulnerability agent
**Prompt:**
> Implement the Vulnerability agent per docs/agents/vulnerability.md, including querybatch splitting, pagination, hydration and severity mapping, with unit tests.

**Verify:** `npm run analyze -- lodash@4.17.15 --only parser,vulnerability` lists High findings with fixed versions.

## Step 3d — Health agent
**Prompt:**
> Implement the Health agent per docs/agents/health.md, including license classification with SPDX OR/AND handling and per-signal failure handling. GitHub calls only when GITHUB_TOKEN is set.

**Verify:** `npm run analyze -- express --only health`; then unset the token and confirm `archived` is null with a warning, not a crash.

## Step 4a — Fix agent (code part) and rule engine
**Prompt:**
> Implement the Fix agent Part A per docs/agents/fix.md and the Summary agent Part A (rules, thresholds, confidence, reasons, recommendedAction) per docs/agents/summary.md. Wire the full pipeline so `npm run analyze -- <pkg>` produces a complete RunResult. Add unit tests for each rule G1–R4.

**Verify:** `npm run analyze -- lodash@4.17.15` → ADOPT_WITH_CONDITIONS, R1, target 4.18.1 (minor: GHSA-r5fr-rjxr-66jc is fixed only in 4.18.x, and 4.18.0 is deprecated).

## Step 4b — Guardrails and curated-run workflow
**Prompt:**
> Implement `guardrails.ts` (verdict-upgrade reset, grounding check, verdict word check) and CLI commands `guard <run.json>`, `curate <pkg>[@ver]` (writes runs/<pkg>@<ver>/run.json and changelog.txt), and `publish-runs`. Add tests where a fake AI output upgrades a verdict and one that cites an unknown CVE.

**Then in Claude Code:** `npm run curate -- lodash@4.17.15`, then
> Use the fix-explainer and summary-agent skills on runs/lodash@4.17.15/run.json.

**Verify:** `npm run guard -- runs/lodash@4.17.15/run.json` passes; read the narrative yourself.

## Step 5 — Evaluation
**Prompt:**
> Implement eval per eval/README.md: `eval:record`, `eval` with tuning/holdout sets, confusion matrix, false-Adopt count, report.json, non-zero exit on release-bar failure.

**You do:** pick the TODO packages in cases.yaml, record fixtures, run eval, tune per the loop, and fill eval/CHANGELOG.md. This is the PM work to talk about in interviews.

## Step 6a — Worker
**Prompt:**
> Implement the Cloudflare Worker per PRD §7: endpoints /api/parse, /api/vulns (hydration capped at 40 IDs per call with a continuation cursor), /api/health, /api/fix, /api/verdict, using packages/core. KV cache 24 h per package@version, written only on full success. CORS allowed only for the GitHub Pages origin and localhost. Stay within free-plan limits: 50 subrequests and 10 ms CPU per request.

**Verify:** `npx wrangler dev`, then call each endpoint with curl.

## Step 6b — Web UI
**Prompt:**
> Build the web app per PRD §8 with Vite + React. The browser orchestrates live runs by calling the Worker per agent and shows each agent lane's status. Curated runs load from /data/runs. Pages: Home, Run view with evidence tabs, How it works, Evaluation (reads eval/results report). Label AI-generated text and show fired rule IDs. Use the frontend-design guidance; avoid a generic template look.

**Verify:** run locally against `wrangler dev`; test a curated run, a live run, and a nonexistent package.

## Step 7 — Deploy and link
- `npx wrangler deploy` (Worker), set `GITHUB_TOKEN` with `npx wrangler secret put GITHUB_TOKEN`.
- GitHub Actions workflow to build `web/` and publish to GitHub Pages.
- Add the project card to the "AI & Demo project" section of your website.
