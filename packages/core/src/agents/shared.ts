// Plumbing shared by every agent: injected deps, per-agent source tracking, timing, and the
// "never throw out of an agent" guarantee (CLAUDE.md rules 1–2, contracts.md "Rules for all agents").

import type { AgentName, AgentResult, SourceRef } from "../contracts.js";
import { FetchError, type FetchRequest, type FetchResponse, type Fetcher } from "../fetcher.js";

export interface AgentDeps {
  fetcher: Fetcher;
  now: () => Date;
}

export interface AgentContext {
  /** Fetch through the injected fetcher; records the call in this agent's `sources`. */
  fetch(req: FetchRequest): Promise<FetchResponse>;
  warnings: string[];
}

export interface AgentOutcome<T> {
  status: AgentResult<T>["status"];
  data: T | null;
}

/**
 * Runs an agent body with timing, source tracking and a catch-all. Sources are collected per agent
 * (not from the shared fetcher log) because agents can run in parallel on one fetcher.
 */
export async function runAgent<T>(
  agent: AgentName,
  deps: AgentDeps,
  body: (ctx: AgentContext) => Promise<AgentOutcome<T>>,
): Promise<AgentResult<T>> {
  const started = deps.now();
  // Slots are reserved in call order, not completion order, so parallel requests still give
  // deterministic `sources` (replay must be byte-identical). Failed calls leave an empty slot.
  const slots: (SourceRef | undefined)[] = [];
  const warnings: string[] = [];
  const ctx: AgentContext = {
    warnings,
    async fetch(req) {
      const slot = slots.push(undefined) - 1;
      const res = await deps.fetcher.fetch(req);
      slots[slot] = res.source;
      return res;
    },
  };

  let outcome: AgentOutcome<T>;
  try {
    outcome = await body(ctx);
  } catch (err) {
    warnings.push(`Unexpected error: ${err instanceof Error ? err.message : String(err)}`);
    outcome = { status: "failed", data: null };
  }
  // Contract: data is null only when failed, and failed always has null data.
  if (outcome.status === "failed" || outcome.data === null) outcome = { status: "failed", data: null };

  return {
    agent,
    status: outcome.status,
    startedAt: started.toISOString(),
    durationMs: Math.max(0, deps.now().getTime() - started.getTime()),
    data: outcome.data,
    warnings,
    sources: slots.filter((s): s is SourceRef => s !== undefined),
  };
}

/** Human-readable description of a fetch failure for a warning. */
export function describeFetchError(err: unknown, what: string): string {
  if (err instanceof FetchError) {
    switch (err.kind) {
      case "timeout":
        return `${what} timed out`;
      case "missing-fixture":
        return `${what} has no recorded fixture (${err.message})`;
      default:
        return `${what} failed: ${err.message}`;
    }
  }
  return `${what} failed: ${err instanceof Error ? err.message : String(err)}`;
}

export function isTimeout(err: unknown): boolean {
  return err instanceof FetchError && err.kind === "timeout";
}
