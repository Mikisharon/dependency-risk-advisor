// Cloudflare Worker — the backend for live lookups (PRD §7). One endpoint per agent, so no single
// invocation exceeds the free plan's 50 subrequests; the browser orchestrates the pipeline.
//
//   POST /api/parse    { name, version? }                         → { result, cached }
//   POST /api/vulns    { name, version, tree? } | { …, cursor }   → { result | null, cursor, progress, cached }
//   POST /api/health   { name, version }                          → { result, cached }
//   POST /api/fix      { name, version, tree?, vulnerability? }   → { result, cached }
//   POST /api/verdict  { name, version, parser?, vulnerability?, health?, fix? } → { result, rulesVersion }

import { liveFetcher } from "@dra/core/edge";
import { handleFix, handleHealth, handleParse, handleVerdict, handleVulns, type WorkerDeps } from "./handlers.js";
import { HttpError, isAllowedOrigin, json, readJsonBody, corsHeaders, type Env } from "./http.js";

export type { Env } from "./http.js";

const ROUTES = {
  "/api/parse": handleParse,
  "/api/vulns": handleVulns,
  "/api/health": handleHealth,
  "/api/fix": handleFix,
  "/api/verdict": handleVerdict,
} as const;

export function createWorker(overrides: Partial<WorkerDeps> = {}): ExportedHandler<Env> {
  const deps: WorkerDeps = { makeFetcher: () => liveFetcher(), now: () => new Date(), ...overrides };

  return {
    async fetch(request, env, ctx): Promise<Response> {
      const origin = request.headers.get("origin");
      if (!isAllowedOrigin(origin, env)) return json({ error: "Origin not allowed" }, 403, null);

      const path = new URL(request.url).pathname.replace(/\/+$/, "");
      const handler = ROUTES[path as keyof typeof ROUTES];
      if (!handler) return json({ error: "Not found" }, 404, origin);
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      if (request.method !== "POST") return json({ error: "Use POST" }, 405, origin);

      try {
        const body = await readJsonBody(request);
        return json(await handler(body, env, ctx, deps), 200, origin);
      } catch (err) {
        if (err instanceof HttpError) return json({ error: err.message }, err.status, origin);
        // Agents never throw; this is a bug in the Worker itself. No stack traces to clients.
        return json({ error: "Internal error" }, 500, origin);
      }
    },
  };
}

export default createWorker();
