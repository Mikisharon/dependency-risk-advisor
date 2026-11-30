// Workers KV cache: one entry per agent per package@version, 24 h TTL, written only for results
// with status "ok" that were computed from trusted (server-side) inputs — never from data a
// client sent, which could otherwise poison the cache for every visitor.
// KV Free allows 1,000 writes/day, so the verdict (no subrequests, cheap) is never cached.

import { thresholds, type AgentResult } from "@dra/core/edge";

export const CACHE_TTL_SECONDS = 24 * 60 * 60;
export type CachedAgent = "parser" | "vulnerability" | "health" | "fix";

/** The rules version is part of the key so a rules change never serves stale fix results. */
export function cacheKey(agent: CachedAgent, name: string, version: string): string {
  return `dra:v1:${thresholds.rulesVersion}:${agent}:${name}@${version}`;
}

export async function cacheGet<T>(
  kv: KVNamespace,
  agent: CachedAgent,
  name: string,
  version: string,
): Promise<AgentResult<T> | null> {
  try {
    const hit = await kv.get<AgentResult<T>>(cacheKey(agent, name, version), "json");
    return hit && hit.status === "ok" && hit.agent === agent ? hit : null;
  } catch {
    return null; // a cache problem must never fail the request
  }
}

/** Writes in the background (ctx.waitUntil) and only for full success from trusted inputs. */
export function cachePut(
  ctx: Pick<ExecutionContext, "waitUntil">,
  kv: KVNamespace,
  result: AgentResult<unknown>,
  key: { agent: CachedAgent; name: string; version: string },
  trusted: boolean,
): boolean {
  if (!trusted || result.status !== "ok" || result.data === null) return false;
  ctx.waitUntil(
    kv
      .put(cacheKey(key.agent, key.name, key.version), JSON.stringify(result), { expirationTtl: CACHE_TTL_SECONDS })
      .catch(() => undefined),
  );
  return true;
}
