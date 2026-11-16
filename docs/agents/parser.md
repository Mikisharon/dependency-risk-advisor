# Agent 1 — Parser

**Type:** Code · **Input:** `{ name, version | null }` · **Output:** `AgentResult<ParserOutput>`

## Goal
Turn a package name (and optional version) into a resolved, concrete dependency tree.

## Steps
1. **Normalize the name.** Trim and validate against npm naming rules. Do **not** lowercase: npm names are case-sensitive, and legacy packages such as `JSONStream` exist alongside different lowercase packages (`jsonstream`), so lowercasing would analyze the wrong package. Uppercase letters are accepted because older packages use them. Scoped names (`@scope/pkg`) must be percent-encoded in URLs (`%40scope%2Fpkg`).
2. **Resolve the version.**
   - No version given: `GET https://api.deps.dev/v3/systems/npm/packages/{name}` and pick the version with `isDefault: true`.
   - Version given: confirm it exists in that list. If not, fail with warning "Version X not found".
   - Ranges (`^1.2.0`) are out of scope in v1: reject with a clear message.
3. **Fetch the tree.** `GET https://api.deps.dev/v3/systems/npm/packages/{name}/versions/{version}:dependencies`. The response has `nodes` (with `versionKey` and `relation`: SELF / DIRECT / INDIRECT) and `edges` (`fromNode`, `toNode`, `requirement`).
4. **Compute depth** for each node with a BFS from SELF over `edges`.
5. **Cap** at 500 nodes. If exceeded, keep nodes by ascending depth, set `truncated: true`, add a warning.

## Failure handling
| Case | Behavior |
|---|---|
| Package not found (404) | `status: failed`, warning "Package not found on npm" |
| Dependencies endpoint returns an error but version exists | `status: partial`, nodes = SELF only, warning "Dependency graph unavailable" |
| Timeout (10 s) | `status: failed` |

## Acceptance tests
- `express` (latest) → `nodes[0].relation === "SELF"`, at least 20 DIRECT+INDIRECT nodes, all depths ≥ 1 for non-SELF.
- `@colors/colors` → name encoding works.
- `lodash@0.0.0-does-not-exist` → failed with "Version not found".
- Replaying a fixture yields byte-identical output (determinism).
