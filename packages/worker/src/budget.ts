// Free-plan limits (PRD §7): 50 outbound subrequests per invocation. Every upstream call goes
// through this wrapper, so a bug or a pathological package fails gracefully (the agent records a
// warning) instead of the platform killing the request.

import { FetchError, type Fetcher } from "@dra/core/edge";

export const SUBREQUEST_LIMIT = 50;

export interface BudgetFetcher extends Fetcher {
  readonly used: number;
  readonly remaining: number;
}

export function budgetFetcher(inner: Fetcher, limit = SUBREQUEST_LIMIT): BudgetFetcher {
  let used = 0;
  return {
    get sources() {
      return inner.sources;
    },
    get used() {
      return used;
    },
    get remaining() {
      return Math.max(0, limit - used);
    },
    async fetch(req) {
      if (used >= limit) {
        throw new FetchError("network", `Subrequest budget of ${limit} per call exhausted`, req.url);
      }
      used++;
      return inner.fetch(req);
    },
  };
}
