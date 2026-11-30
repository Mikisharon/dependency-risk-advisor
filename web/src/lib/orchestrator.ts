// Live runs: the browser orchestrates the pipeline by calling one Worker endpoint per agent
// (PRD §7), so no single Worker invocation exceeds the free plan's 50 subrequests.
//   parse → (vulns ∥ health) → fix → verdict
// Any failure degrades: the agent's lane shows "failed", later agents still run where they can,
// and the rule engine lowers confidence (R4). Nothing here throws except programmer errors.

import type {
  AgentName,
  AgentResult,
  FixOutput,
  HealthOutput,
  ParserOutput,
  RunResult,
  SummaryOutput,
  VulnerabilityOutput,
} from "@dra/core/edge";

export const AGENTS: AgentName[] = ["parser", "vulnerability", "health", "fix", "summary"];

export type LaneStatus = "waiting" | "running" | "ok" | "partial" | "failed";

export interface Lane {
  status: LaneStatus;
  durationMs: number | null;
  /** Short live detail: "40 of 95 advisories", "312 packages", … */
  detail: string | null;
  warnings: string[];
}

export type Lanes = Record<AgentName, Lane>;

export interface LiveState {
  lanes: Lanes;
  /** Agent results so far (complete when the run finishes). */
  results: Partial<{ [K in AgentName]: RunResult[K] }>;
  done: boolean;
  /** Set when the run cannot produce a verdict at all (e.g. package not found, Worker down). */
  fatal: string | null;
  run: RunResult | null;
}

export interface OrchestratorOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  onUpdate?: (state: LiveState) => void;
}

class WorkerError extends Error {}

export function initialLanes(): Lanes {
  const waiting = (): Lane => ({ status: "waiting", durationMs: null, detail: null, warnings: [] });
  return { parser: waiting(), vulnerability: waiting(), health: waiting(), fix: waiting(), summary: waiting() };
}

function failed<T>(agent: AgentName, message: string, now: Date): AgentResult<T> {
  return { agent, status: "failed", startedAt: now.toISOString(), durationMs: 0, data: null, warnings: [message], sources: [] };
}

export async function runLive(input: { name: string; version: string | null }, opts: OrchestratorOptions): Promise<LiveState> {
  const doFetch = opts.fetchImpl ?? fetch.bind(globalThis);
  const now = opts.now ?? (() => new Date());
  const base = opts.baseUrl.replace(/\/+$/, "");
  const state: LiveState = { lanes: initialLanes(), results: {}, done: false, fatal: null, run: null };
  const emit = () => opts.onUpdate?.(structuredClone(state));

  const post = async <R>(path: string, body: unknown): Promise<R> => {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      throw new WorkerError(`The analysis service is unreachable (${base})`);
    }
    let json: { error?: string } & R;
    try {
      json = await res.json();
    } catch {
      throw new WorkerError(`The analysis service returned an unreadable response (HTTP ${res.status})`);
    }
    if (!res.ok) throw new WorkerError(json.error ?? `HTTP ${res.status}`);
    return json;
  };

  const lane = (agent: AgentName, patch: Partial<Lane>) => {
    state.lanes[agent] = { ...state.lanes[agent], ...patch };
    emit();
  };
  const settle = <T>(agent: AgentName, result: AgentResult<T>, detail: string | null) => {
    (state.results as Record<string, unknown>)[agent] = result;
    lane(agent, { status: result.status, durationMs: result.durationMs, detail, warnings: result.warnings });
    return result;
  };
  /** Runs one agent call; a Worker/HTTP error becomes a failed AgentResult, never an exception. */
  const step = async <T>(
    agent: AgentName,
    call: () => Promise<AgentResult<T>>,
    describe: (r: AgentResult<T>) => string | null,
  ): Promise<AgentResult<T>> => {
    lane(agent, { status: "running" });
    const t0 = performance.now();
    try {
      const r = await call();
      return settle(agent, r, r.data ? describe(r) : null);
    } catch (err) {
      const r = failed<T>(agent, err instanceof Error ? err.message : String(err), now());
      r.durationMs = Math.round(performance.now() - t0);
      return settle(agent, r, null);
    }
  };

  // 1. Parser — without a resolved package nothing else can run.
  const parser = await step<ParserOutput>(
    "parser",
    async () => (await post<{ result: AgentResult<ParserOutput> }>("/api/parse", input)).result,
    (r) => `${r.data!.nodes.length} packages${r.data!.truncated ? " (truncated)" : ""}`,
  );
  const tree = parser.data;
  if (!tree) {
    state.fatal = parser.warnings[0] ?? "The package could not be resolved";
    for (const a of AGENTS.slice(1)) lane(a, { status: "failed", detail: "Skipped", warnings: ["Skipped: the parser failed"] });
    state.done = true;
    emit();
    return state;
  }
  const pkg = { name: tree.root.name, version: tree.root.version };

  // 2. Vulnerability ∥ Health. Vulns hydrates ≤ 40 advisories per call and returns a cursor.
  const [vulns, health] = await Promise.all([
    step<VulnerabilityOutput>(
      "vulnerability",
      async () => {
        type VulnsResponse = { result: AgentResult<VulnerabilityOutput> | null; cursor: string | null; progress: { hydrated: number; total: number } | null };
        let res = await post<VulnsResponse>("/api/vulns", { ...pkg, tree });
        for (let calls = 1; res.cursor; calls++) {
          if (calls > 100) throw new WorkerError("Too many vulnerability pages");
          if (res.progress) lane("vulnerability", { detail: `${res.progress.hydrated} of ${res.progress.total} advisories` });
          res = await post<VulnsResponse>("/api/vulns", { ...pkg, cursor: res.cursor });
        }
        if (!res.result) throw new WorkerError("Vulnerability scan ended without a result");
        return res.result;
      },
      (r) => {
        const n = r.data!.findings.length;
        return n === 0 ? "no known vulnerabilities" : `${n} finding${n === 1 ? "" : "s"}`;
      },
    ),
    step<HealthOutput>(
      "health",
      async () => (await post<{ result: AgentResult<HealthOutput> }>("/api/health", pkg)).result,
      (r) => `license ${r.data!.license.value ?? "unknown"}`,
    ),
  ]);

  // 3. Fix — needs the findings.
  const fix = vulns.data
    ? await step<FixOutput>(
        "fix",
        async () => (await post<{ result: AgentResult<FixOutput> }>("/api/fix", { ...pkg, tree, vulnerability: vulns })).result,
        (r) => (r.data!.recommended ? `upgrade to ${r.data!.recommended.targetVersion}` : r.data!.unfixable.length ? `${r.data!.unfixable.length} unfixable` : "nothing to fix"),
      )
    : settle<FixOutput>("fix", failed("fix", "Skipped: the vulnerability agent failed, so there are no findings to fix", now()), null);

  // 4. Verdict — the rule engine on whatever the agents produced.
  let rulesVersion = "unknown";
  const summary = await step<SummaryOutput>(
    "summary",
    async () => {
      const res = await post<{ result: AgentResult<SummaryOutput>; rulesVersion: string }>("/api/verdict", {
        ...pkg,
        parser,
        vulnerability: vulns,
        health,
        fix,
      });
      rulesVersion = res.rulesVersion;
      return res.result;
    },
    (r) => r.data!.ruleVerdict.replaceAll("_", " ").toLowerCase(),
  );
  if (!summary.data) state.fatal = summary.warnings[0] ?? "No verdict could be produced";

  state.run = {
    schemaVersion: 1,
    mode: "live",
    input,
    parser,
    vulnerability: vulns,
    health,
    fix,
    summary,
    generatedAt: now().toISOString(),
    rulesVersion,
  };
  state.done = true;
  emit();
  return state;
}
