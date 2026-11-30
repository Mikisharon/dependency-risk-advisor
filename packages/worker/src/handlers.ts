// One endpoint per agent (PRD §7). The browser orchestrates:
//   /api/parse → (/api/vulns ∥ /api/health) → /api/fix → /api/verdict
// Every endpoint takes { name, version } plus, optionally, the earlier agents' results. Results
// for that package@version found in KV (trusted: computed here) take precedence over results the
// client sent; anything computed from client-sent data is returned but never cached.

import semver from "semver";
import {
  fix,
  health,
  parser,
  summary,
  thresholds,
  vulnerability,
  type AgentDeps,
  type AgentName,
  type AgentResult,
  type FetchRequest,
  type Fetcher,
  type FixOutput,
  type HealthOutput,
  type ParserOutput,
  type SourceRef,
  type VulnerabilityOutput,
} from "@dra/core/edge";
import { budgetFetcher } from "./budget.js";
import { cacheGet, cachePut } from "./cache.js";
import { decodeCursor, encodeCursor, type VulnsState } from "./cursor.js";
import { HttpError, type Env } from "./http.js";

/** vulnerability.md step 3: at most 40 hydrations per Worker invocation. */
export const HYDRATE_PER_CALL = 40;

export interface WorkerDeps {
  makeFetcher: () => Fetcher;
  now: () => Date;
}

type Body = Record<string, unknown>;
type Ctx = Pick<ExecutionContext, "waitUntil">;

// ---------- input validation ----------

function packageName(body: Body): string {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!parser.isValidNpmName(name)) throw new HttpError(400, "`name` must be a valid npm package name");
  return name;
}

/** Every endpoint except /api/parse needs the exact version /api/parse resolved. */
function exactPackage(body: Body): { name: string; version: string } {
  const name = packageName(body);
  const version = typeof body.version === "string" ? body.version.trim() : "";
  if (!semver.valid(version)) throw new HttpError(400, "`version` must be an exact version (use the one /api/parse returned)");
  return { name, version };
}

const RELATIONS = new Set(["SELF", "DIRECT", "INDIRECT"]);
const STATUSES = new Set(["ok", "partial", "failed"]);

function asTree(x: unknown, name: string, version: string): ParserOutput {
  const t = x as Partial<ParserOutput> | null;
  const nodesOk =
    Array.isArray(t?.nodes) &&
    t.nodes.length > 0 &&
    t.nodes.length <= parser.NODE_CAP &&
    t.nodes.every(
      (n) =>
        typeof n?.name === "string" && typeof n.version === "string" && RELATIONS.has(n.relation) && typeof n.depth === "number",
    );
  if (!t || !nodesOk || t.root?.name !== name || t.root?.version !== version || !Array.isArray(t.edges)) {
    throw new HttpError(400, "`tree` must be the ParserOutput for this package@version");
  }
  return t as ParserOutput;
}

function asResult<T>(x: unknown, agent: AgentName): AgentResult<T> | null {
  if (x === undefined || x === null) return null;
  const r = x as Partial<AgentResult<T>>;
  const ok =
    r.agent === agent &&
    STATUSES.has(r.status as string) &&
    (r.data === null || (typeof r.data === "object" && r.data !== undefined)) &&
    (r.status !== "failed" || r.data === null) &&
    Array.isArray(r.warnings) &&
    Array.isArray(r.sources);
  if (!ok) throw new HttpError(400, `\`${agent}\` must be the AgentResult returned by its endpoint`);
  return r as AgentResult<T>;
}

function notProvided<T>(agent: AgentName, now: Date): AgentResult<T> {
  return {
    agent,
    status: "failed",
    startedAt: now.toISOString(),
    durationMs: 0,
    data: null,
    warnings: ["Not provided to /api/verdict"],
    sources: [],
  };
}

function agentDeps(d: WorkerDeps): AgentDeps & { fetcher: ReturnType<typeof budgetFetcher> } {
  return { fetcher: budgetFetcher(d.makeFetcher()), now: d.now };
}

// ---------- /api/parse ----------

export async function handleParse(body: Body, env: Env, ctx: Ctx, d: WorkerDeps) {
  const name = packageName(body);
  const version = typeof body.version === "string" && body.version.trim() ? body.version.trim() : null;
  if (version !== null && semver.valid(version)) {
    const hit = await cacheGet<ParserOutput>(env.CACHE, "parser", name, version);
    if (hit) return { result: hit, cached: true };
  }
  // Ranges and tags are rejected by the parser itself, with its own warning.
  const result = await parser.analyze({ name, version }, agentDeps(d));
  const root = result.data?.root;
  if (root) cachePut(ctx, env.CACHE, result, { agent: "parser", name, version: root.version }, true);
  return { result, cached: false };
}

// ---------- /api/health ----------

export async function handleHealth(body: Body, env: Env, ctx: Ctx, d: WorkerDeps) {
  const { name, version } = exactPackage(body);
  const hit = await cacheGet(env.CACHE, "health", name, version);
  if (hit) return { result: hit, cached: true };
  const result = await health.analyze({ name, version }, agentDeps(d), { githubToken: env.GITHUB_TOKEN?.trim() || null });
  cachePut(ctx, env.CACHE, result, { agent: "health", name, version }, true);
  return { result, cached: false };
}

// ---------- /api/vulns ----------

/**
 * First call: { name, version, tree? } → OSV querybatch, then hydrate up to 40 IDs.
 * Later calls: { name, version, cursor } → hydrate the next IDs.
 * While IDs remain the response is { result: null, cursor, progress }; the last call returns the
 * complete AgentResult (cursor null).
 */
export async function handleVulns(body: Body, env: Env, ctx: Ctx, d: WorkerDeps) {
  const { name, version } = exactPackage(body);
  const deps = agentDeps(d);
  const sources: SourceRef[] = [];
  const net = {
    async fetch(req: FetchRequest) {
      const res = await deps.fetcher.fetch(req);
      sources.push(res.source);
      return res;
    },
  };

  let state: VulnsState;
  if (typeof body.cursor === "string") {
    state = await decodeCursor(body.cursor, env.CURSOR_SECRET, { name, version });
  } else {
    const hit = await cacheGet<VulnerabilityOutput>(env.CACHE, "vulnerability", name, version);
    if (hit) return { result: hit, cursor: null, progress: null, cached: true };

    const cachedTree = await cacheGet<ParserOutput>(env.CACHE, "parser", name, version);
    const tree = cachedTree?.data ?? (body.tree !== undefined ? asTree(body.tree, name, version) : null);
    if (!tree) throw new HttpError(400, "No dependency tree: call /api/parse first or include `tree`");

    const startedAt = d.now().toISOString();
    let idsPerNode: string[][];
    try {
      idsPerNode = await vulnerability.queryIds(tree.nodes, net);
    } catch (err) {
      const result: AgentResult<VulnerabilityOutput> = {
        agent: "vulnerability",
        status: "failed",
        startedAt,
        durationMs: Math.max(0, d.now().getTime() - Date.parse(startedAt)),
        data: null,
        warnings: [err instanceof Error ? err.message : String(err)],
        sources,
      };
      return { result, cursor: null, progress: null, cached: false };
    }
    const ids = [...new Set(idsPerNode.flat())].sort();
    const index = new Map(ids.map((id, i) => [id, i]));
    state = {
      v: 1,
      name,
      version,
      startedAt,
      trusted: cachedTree !== null,
      nodes: tree.nodes,
      ids,
      idsPerNode: idsPerNode.map((list) => list.map((id) => index.get(id)!)),
      next: 0,
      hydrated: [],
      failed: [],
      warnings: [],
      sources: [],
    };
  }

  // Hydrate the next slice within this call's subrequest budget.
  const idsPerNode = state.idsPerNode.map((list) => list.map((i) => state.ids[i]!));
  const take = Math.min(HYDRATE_PER_CALL, deps.fetcher.remaining, state.ids.length - state.next);
  const slice = state.ids.slice(state.next, state.next + take);
  if (slice.length) {
    const names = vulnerability.namesById(state.nodes, idsPerNode);
    const { records, failed } = await vulnerability.hydrate(slice, net);
    for (const id of slice) {
      const record = records.get(id);
      if (record) state.hydrated.push(vulnerability.compactRecord(record, names.get(id) ?? []));
      else state.failed.push([id, failed.get(id) ?? "unknown error"]);
    }
  }
  state.next += slice.length;
  state.sources.push(...sources);
  const progress = { hydrated: state.next, total: state.ids.length };

  if (state.next < state.ids.length) {
    return { result: null, cursor: await encodeCursor(state, env.CURSOR_SECRET), progress, cached: false };
  }

  const out = vulnerability.assemble(
    state.nodes,
    idsPerNode,
    new Map(state.hydrated.map((h) => [h.id, h])),
    new Map(state.failed),
  );
  const result: AgentResult<VulnerabilityOutput> = {
    agent: "vulnerability",
    status: out.status,
    startedAt: state.startedAt,
    durationMs: Math.max(0, d.now().getTime() - Date.parse(state.startedAt)),
    data: out.data,
    warnings: [...state.warnings, ...out.warnings],
    sources: state.sources,
  };
  cachePut(ctx, env.CACHE, result, { agent: "vulnerability", name, version }, state.trusted);
  return { result, cursor: null, progress, cached: false };
}

// ---------- /api/fix ----------

export async function handleFix(body: Body, env: Env, ctx: Ctx, d: WorkerDeps) {
  const { name, version } = exactPackage(body);
  const hit = await cacheGet(env.CACHE, "fix", name, version);
  if (hit) return { result: hit, cached: true };

  const [cachedTree, cachedVulns] = await Promise.all([
    cacheGet<ParserOutput>(env.CACHE, "parser", name, version),
    cacheGet<VulnerabilityOutput>(env.CACHE, "vulnerability", name, version),
  ]);
  const tree = cachedTree?.data ?? (body.tree !== undefined ? asTree(body.tree, name, version) : null);
  const vulns = cachedVulns?.data ?? asResult<VulnerabilityOutput>(body.vulnerability, "vulnerability")?.data ?? null;
  if (!tree || !vulns) {
    throw new HttpError(400, "Fix needs the dependency tree and vulnerability results: include `tree` and `vulnerability`");
  }
  const result = await fix.analyze({ tree, vulnerabilities: vulns }, agentDeps(d));
  cachePut(ctx, env.CACHE, result, { agent: "fix", name, version }, cachedTree !== null && cachedVulns !== null);
  return { result, cached: false };
}

// ---------- /api/verdict ----------

export async function handleVerdict(body: Body, env: Env, _ctx: Ctx, d: WorkerDeps) {
  const { name, version } = exactPackage(body);
  const now = d.now();
  const pick = async <T>(agent: "parser" | "vulnerability" | "health" | "fix"): Promise<AgentResult<T>> =>
    (await cacheGet<T>(env.CACHE, agent, name, version)) ?? asResult<T>(body[agent], agent) ?? notProvided<T>(agent, now);

  const [parserR, vulnR, healthR, fixR] = await Promise.all([
    pick<ParserOutput>("parser"),
    pick<VulnerabilityOutput>("vulnerability"),
    pick<HealthOutput>("health"),
    pick<FixOutput>("fix"),
  ]);
  const result = await summary.analyze(
    { parser: parserR, vulnerability: vulnR, health: healthR, fix: fixR },
    { fetcher: budgetFetcher(d.makeFetcher(), 0), now: d.now },
  );
  return { result, rulesVersion: thresholds.rulesVersion, cached: false };
}
