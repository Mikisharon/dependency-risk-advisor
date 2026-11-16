// Cloudflare Worker entry point. Endpoints (/api/parse, /api/vulns, /api/health, /api/fix,
// /api/verdict), Wrangler config and the KV cache are added in build-plan step 6a.
import type { RunResult } from "@dra/core";

export type { RunResult };

export default {
  async fetch(): Promise<Response> {
    return new Response("Not implemented", { status: 501 });
  },
};
