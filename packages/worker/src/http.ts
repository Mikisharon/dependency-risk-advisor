// HTTP plumbing: CORS (GitHub Pages origin + localhost only), JSON responses, request parsing.

export interface Env {
  /** Workers KV: 24 h cache of agent results per package@version. */
  CACHE: KVNamespace;
  /** Comma-separated exact origins, e.g. "https://name.github.io". localhost is always allowed. */
  ALLOWED_ORIGINS?: string;
  /** Worker secret. Health calls GitHub only when set (health.md). */
  GITHUB_TOKEN?: string;
  /** Worker secret. Signs /api/vulns cursors; without it, cursor results are never cached. */
  CURSOR_SECRET?: string;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Max request body: a full run's agent results, with room to spare. */
export const MAX_BODY_BYTES = 2_000_000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** null origin = not a browser request (curl, server-to-server): allowed, no CORS headers needed. */
export function isAllowedOrigin(origin: string | null, env: Pick<Env, "ALLOWED_ORIGINS">): boolean {
  if (origin === null) return true;
  const allowed = (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/$/, ""))
    .filter(Boolean);
  if (allowed.includes(origin)) return true;
  try {
    const u = new URL(origin);
    return (u.protocol === "http:" || u.protocol === "https:") && LOCAL_HOSTS.has(u.hostname) && u.pathname === "/";
  } catch {
    return false;
  }
}

export function corsHeaders(origin: string | null): Record<string, string> {
  if (origin === null) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

export function json(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...corsHeaders(origin) },
  });
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, "Request body too large");
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, "Request body too large");
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    throw new HttpError(400, "Request body is not valid JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Request body must be a JSON object");
  return body as Record<string, unknown>;
}
