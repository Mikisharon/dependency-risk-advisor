# CLAUDE.md — Dependency Risk Advisor

Read `docs/PRD.md` and `docs/contracts.md` before any change. Agent behavior is specified in `docs/agents/*.md`; the spec wins over your assumptions. If a spec is ambiguous or wrong, stop and say so instead of guessing.

## Stack
- TypeScript everywhere, Node 20+, npm workspaces.
- `packages/core` — agents, contracts, rules, guardrails. No framework, no I/O except through an injected `fetcher`.
- `packages/cli` — `analyze`, `curate`, `guard`, `publish-runs`, `eval`, `eval:record`, `eval:ai` commands.
- `packages/worker` — Cloudflare Worker (Wrangler), one endpoint per agent, Workers KV cache.
- `web` — Vite + React + TypeScript, static build for GitHub Pages.
- Tests: Vitest. Libraries: `semver`, `yaml`. Keep dependencies minimal — this is a dependency-risk tool.

## Layout
```
packages/core/src/{contracts,rules,thresholds,guardrails,fetcher}.ts
packages/core/src/agents/{parser,vulnerability,health,fix,summary}.ts
packages/cli/src/
packages/worker/src/
web/src/   web/public/data/runs/
runs/<pkg>@<ver>/{run.json,changelog.txt}   # curated working files
eval/
docs/
```

## Rules
1. Agents are pure: `analyze(input, deps: { fetcher, now })`. Never call `fetch` directly.
2. Never throw out of an agent; return `AgentResult` with `status` and `warnings`.
3. Unknown data is `null`. Never fill gaps with guesses.
4. Rule thresholds live only in `thresholds.ts`. Changing one requires bumping `rulesVersion` and adding a line to `eval/CHANGELOG.md`.
5. No secrets in `web/`. `GITHUB_TOKEN` is read from env in the CLI and from a Worker secret in the Worker.
6. Every agent needs unit tests that run against fixtures, not the network.
7. Work in small steps matching `docs/build-plan.md`; run `npm test` before saying a step is done.

## AI steps
Fix explanations and Summary narratives are produced by the skills in `.claude/skills/`. After any AI step, run `npm run guard -- <run.json>`; never hand-edit around a guardrail failure.
