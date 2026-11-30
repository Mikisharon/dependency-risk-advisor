# Agent 3 — Health

**Type:** Code · **Input:** `ParserOutput.root` · **Output:** `AgentResult<HealthOutput>`

## Goal
Describe how well-maintained, popular and legally safe the **root package** is. (Transitive health is out of scope in v1.)

## Sources, in priority order
| Signal | Primary source | Fallback |
|---|---|---|
| license | deps.dev `GET /v3/systems/npm/packages/{name}/versions/{version}` → `licenses` | npm version document `license` |
| deprecated | npm version document `GET https://registry.npmjs.org/{name}/{version}` → `deprecated` | — |
| lastReleaseAt | deps.dev `GET /v3/systems/npm/packages/{name}` → max of `versions[].publishedAt` | — |
| maintainersCount | npm version document `maintainers.length` (maintainers when this version was published) | — |
| weeklyDownloads | `GET https://api.npmjs.org/downloads/point/last-week/{name}` | — |
| repo | deps.dev version → `relatedProjects` (relationType SOURCE_REPO) | npm version document `repository.url` |
| openIssues, scorecard | deps.dev `GET /v3/projects/{github.com%2Fowner%2Frepo}` | GitHub API |
| archived, lastCommitAt | GitHub `GET /repos/{owner}/{repo}` (`archived`, `pushed_at`) | — |

Use GitHub **only** for `archived` and `lastCommitAt`, with a token stored as a Worker secret / local env var `GITHUB_TOKEN`. Without a token, skip and leave `null`.

Note: never fetch the full npm registry document (`GET https://registry.npmjs.org/{name}`). It is several MB for large packages, and even the abbreviated form (`Accept: application/vnd.npm.install-v1+json`) took 10.6 ms (react, 3 MB) and 16.7 ms (typescript, 8.8 MB) of CPU just to parse — over the Worker's 10 ms limit (measured 2026-11-30). The per-version document is 2–4 KB and has `license`, `deprecated`, `repository` and `maintainers`; deps.dev's version list (also used by the Parser and Fix agents) supplies publish dates. CLI and Worker use the same sources, so the eval scores what live users see.

## License classification
| Class | Examples |
|---|---|
| permissive | MIT, ISC, BSD-2-Clause, BSD-3-Clause, Apache-2.0, 0BSD, Unlicense |
| weak-copyleft | LGPL-*, MPL-2.0, EPL-2.0 |
| strong-copyleft | GPL-*, AGPL-*, SSPL-1.0 |
| unknown | non-SPDX string, "SEE LICENSE IN …" |
| none | missing or "UNLICENSED" |

For SPDX expressions with `OR`, use the most permissive option; with `AND`, the most restrictive.

## Failure handling
Each signal is independent. A failed source sets that signal to `{ value: null, source: null }` and adds a warning. Status is `partial` if any signal is null due to failure **or could not be determined** — no linked source repository, a repository GitHub signals can't be read for (no `GITHUB_TOKEN`, or not hosted on github.com), or a required field missing from a successful response. A project that simply has no OpenSSF Scorecard does not make the result partial. Status is `failed` only if every source failed. (The `no-repo` eval case relies on this: missing repo data must lower confidence.)

`source` semantics: a non-null `source` with a null `value` means the source was checked and the answer is "none" (e.g. not deprecated, no license declared). `source: null` means unknown.

## Acceptance tests
- `express` → permissive, not deprecated, repo resolved, downloads > 1,000,000.
- A known deprecated package → `deprecated.value` is a non-empty string.
- License expression unit tests: `MIT OR GPL-3.0` → permissive; `MIT AND GPL-3.0` → strong-copyleft.
