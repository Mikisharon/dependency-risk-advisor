# Agent 3 — Health

**Type:** Code · **Input:** `ParserOutput.root` · **Output:** `AgentResult<HealthOutput>`

## Goal
Describe how well-maintained, popular and legally safe the **root package** is. (Transitive health is out of scope in v1.)

## Sources, in priority order
| Signal | Primary source | Fallback |
|---|---|---|
| license | deps.dev `GET /v3/systems/npm/packages/{name}/versions/{version}` → `licenses` | npm registry `license` |
| deprecated | npm registry `GET https://registry.npmjs.org/{name}` → `versions[v].deprecated` | — |
| lastReleaseAt | npm registry `time` (max of version publish times, excluding `created`/`modified`) | — |
| maintainersCount | npm registry `maintainers.length` | — |
| weeklyDownloads | `GET https://api.npmjs.org/downloads/point/last-week/{name}` | — |
| repo | deps.dev version → `relatedProjects` (relationType SOURCE_REPO) | npm `repository.url` |
| openIssues, scorecard | deps.dev `GET /v3/projects/{github.com%2Fowner%2Frepo}` | GitHub API |
| archived, lastCommitAt | GitHub `GET /repos/{owner}/{repo}` (`archived`, `pushed_at`) | — |

Use GitHub **only** for `archived` and `lastCommitAt`, with a token stored as a Worker secret / local env var `GITHUB_TOKEN`. Without a token, skip and leave `null`.

Note: the npm registry document for large packages can be several MB. In the Worker, request with header `Accept: application/vnd.npm.install-v1+json` (abbreviated metadata) for deprecation and versions, and fetch the full document only if `time` is needed and missing. Watch the 10 ms CPU limit — avoid parsing the full document in the Worker if possible.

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
