// Agent 1 — Parser. Spec: docs/agents/parser.md.
// Resolves a package name (+ optional exact version) to a concrete dependency tree via deps.dev.

import semver from "semver";
import type { AgentResult, DepEdge, DepNode, ParserOutput } from "../contracts.js";
import { describeFetchError, isTimeout, runAgent, type AgentContext, type AgentDeps, type AgentOutcome } from "./shared.js";

export interface ParserInput {
  name: string;
  version: string | null;   // exact version; null = latest (deps.dev default)
}

/** Maximum nodes kept in a tree (parser.md step 5). */
export const NODE_CAP = 500;

const DEPS_DEV_NPM = "https://api.deps.dev/v3/systems/npm/packages/";
const RELATIONS = new Set<DepNode["relation"]>(["SELF", "DIRECT", "INDIRECT"]);

// npm naming rules, permissive enough for legacy packages (uppercase allowed — see parser.md step 1).
const NPM_NAME = /^(?:@[A-Za-z0-9~-][A-Za-z0-9._~-]*\/)?[A-Za-z0-9~-][A-Za-z0-9._~-]*$/;
const MAX_NAME_LENGTH = 214;

export function isValidNpmName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_NAME_LENGTH && NPM_NAME.test(name);
}

/** `@scope/pkg` → `%40scope%2Fpkg` (parser.md step 1). */
export function encodeName(name: string): string {
  return encodeURIComponent(name);
}

export function analyze(input: ParserInput, deps: AgentDeps): Promise<AgentResult<ParserOutput>> {
  return runAgent<ParserOutput>("parser", deps, (ctx) => parse(input, ctx));
}

async function parse(input: ParserInput, ctx: AgentContext): Promise<AgentOutcome<ParserOutput>> {
  const fail = (warning: string): AgentOutcome<ParserOutput> => {
    ctx.warnings.push(warning);
    return { status: "failed", data: null };
  };

  // 1. Normalize the name.
  const name = input.name.trim();
  if (!isValidNpmName(name)) return fail(`Invalid npm package name "${name}"`);

  // Ranges and tags are out of scope in v1: only exact versions.
  const requestedVersion = input.version?.trim() || null;
  let exact: string | null = null;
  if (requestedVersion !== null) {
    exact = semver.valid(requestedVersion);
    if (exact === null) {
      return fail(
        semver.validRange(requestedVersion)
          ? `Version ranges are not supported: "${requestedVersion}". Give an exact version such as 1.2.3.`
          : `"${requestedVersion}" is not a valid version. Give an exact version such as 1.2.3.`,
      );
    }
  }

  // 2. Resolve the version.
  let versionsBody: unknown;
  try {
    const res = await ctx.fetch({ url: `${DEPS_DEV_NPM}${encodeName(name)}` });
    if (res.status === 404) return fail("Package not found on npm");
    if (!res.ok) return fail(`deps.dev package lookup returned HTTP ${res.status}`);
    versionsBody = res.json();
  } catch (err) {
    return fail(describeFetchError(err, "deps.dev package lookup"));
  }

  const versions = readVersions(versionsBody);
  if (versions === null) return fail("Unexpected response from deps.dev package lookup");

  let version: string;
  if (exact === null) {
    const defaults = versions.filter((v) => v.isDefault);
    if (defaults.length !== 1) return fail("deps.dev reports no single default (latest) version");
    version = defaults[0]!.version;
  } else {
    if (!versions.some((v) => v.version === exact)) return fail(`Version ${requestedVersion} not found`);
    version = exact;
  }

  const root = { name, version };
  const selfOnly = (warning: string): AgentOutcome<ParserOutput> => {
    ctx.warnings.push(warning);
    return {
      status: "partial",
      data: { root, requestedVersion, nodes: [{ ...root, relation: "SELF", depth: 0 }], edges: [], truncated: false },
    };
  };

  // 3. Fetch the tree.
  let graphBody: unknown;
  try {
    const res = await ctx.fetch({
      url: `${DEPS_DEV_NPM}${encodeName(name)}/versions/${encodeURIComponent(version)}:dependencies`,
    });
    if (!res.ok) return selfOnly(`Dependency graph unavailable: deps.dev returned HTTP ${res.status}`);
    graphBody = res.json();
  } catch (err) {
    if (isTimeout(err)) return fail(describeFetchError(err, "deps.dev dependency graph"));
    return selfOnly(`Dependency graph unavailable: ${describeFetchError(err, "deps.dev dependency graph")}`);
  }

  const graph = readGraph(graphBody);
  if (graph === null) return selfOnly("Dependency graph unavailable: unexpected response from deps.dev");

  let partial = false;
  if (graph.error) {
    ctx.warnings.push(`deps.dev reported a resolution problem: ${graph.error}`);
    partial = true;
  }
  const unresolved = graph.nodes.filter((n) => n.errors > 0).length;
  if (unresolved > 0) {
    ctx.warnings.push(`deps.dev could not fully resolve ${unresolved} node(s); the tree may be incomplete`);
    partial = true;
  }

  // 4. Depth by BFS from SELF.
  const selfIndex = graph.nodes.findIndex((n) => n.relation === "SELF");
  const depth = bfsDepths(graph.nodes.length, graph.edges, selfIndex);

  const reachable = graph.nodes.map((_, i) => i).filter((i) => depth[i] !== undefined);
  const unreachable = graph.nodes.length - reachable.length;
  if (unreachable > 0) {
    ctx.warnings.push(`Dropped ${unreachable} node(s) not reachable from the root in the deps.dev graph`);
    partial = true;
  }

  // Order by depth (stable on deps.dev order) so SELF is nodes[0] and truncation keeps the shallowest.
  const ordered = reachable.sort((a, b) => depth[a]! - depth[b]! || a - b);

  // 5. Cap.
  let truncated = false;
  let kept = ordered;
  if (ordered.length > NODE_CAP) {
    truncated = true;
    partial = true;
    kept = ordered.slice(0, NODE_CAP);
    ctx.warnings.push(
      `Dependency tree has ${ordered.length} nodes; kept the ${NODE_CAP} closest to the root. Deeper nodes were not analyzed.`,
    );
  }

  const newIndex = new Map<number, number>(kept.map((old, i) => [old, i]));
  const nodes: DepNode[] = kept.map((old) => {
    const n = graph.nodes[old]!;
    return { name: n.name, version: n.version, relation: n.relation, depth: depth[old]! };
  });
  const edges: DepEdge[] = [];
  for (const e of graph.edges) {
    const from = newIndex.get(e.from);
    const to = newIndex.get(e.to);
    if (from !== undefined && to !== undefined) edges.push({ from, to, requirement: e.requirement });
  }

  return {
    status: partial ? "partial" : "ok",
    data: { root, requestedVersion, nodes, edges, truncated },
  };
}

// ---------- deps.dev response readers (defensive: unexpected shape → null) ----------

interface RawVersion {
  version: string;
  isDefault: boolean;
}

function readVersions(body: unknown): RawVersion[] | null {
  const list = (body as { versions?: unknown })?.versions;
  if (!Array.isArray(list)) return null;
  const out: RawVersion[] = [];
  for (const v of list) {
    const version = v?.versionKey?.version;
    if (typeof version !== "string") return null;
    out.push({ version, isDefault: v.isDefault === true });
  }
  return out;
}

interface RawGraph {
  nodes: { name: string; version: string; relation: DepNode["relation"]; errors: number }[];
  edges: { from: number; to: number; requirement: string }[];
  error: string;
}

function readGraph(body: unknown): RawGraph | null {
  const b = body as { nodes?: unknown; edges?: unknown; error?: unknown } | null;
  if (!b || !Array.isArray(b.nodes)) return null;
  const rawEdges = b.edges ?? [];
  if (!Array.isArray(rawEdges)) return null;

  const nodes: RawGraph["nodes"] = [];
  for (const n of b.nodes) {
    const name = n?.versionKey?.name;
    const version = n?.versionKey?.version;
    const relation = n?.relation;
    if (typeof name !== "string" || typeof version !== "string" || !RELATIONS.has(relation)) return null;
    nodes.push({ name, version, relation, errors: Array.isArray(n.errors) ? n.errors.length : 0 });
  }
  if (nodes.filter((n) => n.relation === "SELF").length !== 1) return null;

  const edges: RawGraph["edges"] = [];
  for (const e of rawEdges) {
    const from = e?.fromNode ?? 0; // deps.dev (proto3 JSON) omits zero-valued fields
    const to = e?.toNode ?? 0;
    if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
    if (from < 0 || to < 0 || from >= nodes.length || to >= nodes.length) return null;
    edges.push({ from, to, requirement: typeof e.requirement === "string" ? e.requirement : "" });
  }

  return { nodes, edges, error: typeof b.error === "string" ? b.error : "" };
}

function bfsDepths(count: number, edges: RawGraph["edges"], start: number): (number | undefined)[] {
  const adjacency: number[][] = Array.from({ length: count }, () => []);
  for (const e of edges) adjacency[e.from]!.push(e.to);
  const depth: (number | undefined)[] = new Array(count).fill(undefined);
  depth[start] = 0;
  const queue = [start];
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head]!;
    for (const next of adjacency[cur]!) {
      if (depth[next] === undefined) {
        depth[next] = depth[cur]! + 1;
        queue.push(next);
      }
    }
  }
  return depth;
}
