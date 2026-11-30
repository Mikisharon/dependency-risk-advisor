// /api/vulns continuation cursor: base64url(JSON state) + "." + base64url(HMAC-SHA256).
// The Worker is stateless (KV Free has 1,000 writes/day), so the state between hydration calls
// travels with the browser. The signature (CURSOR_SECRET) stops a client from editing it — only
// a cursor with a valid signature can produce a cached result. Without a secret, cursors are
// unsigned and their results are never cached.

import type { DepNode, SourceRef, vulnerability } from "@dra/core/edge";
import { HttpError } from "./http.js";

export interface VulnsState {
  v: 1;
  name: string;
  version: string;
  startedAt: string;
  trusted: boolean; // tree came from the KV cache (server-side), not from the client
  nodes: DepNode[];
  ids: string[]; // unique IDs, sorted
  idsPerNode: number[][]; // indices into `ids`, per node
  next: number; // next index in `ids` to hydrate
  hydrated: vulnerability.HydratedVuln[];
  failed: [string, string][]; // [id, reason]
  warnings: string[];
  sources: SourceRef[];
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array {
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmac(secret: string, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export async function encodeCursor(state: VulnsState, secret: string | undefined): Promise<string> {
  const payload = enc.encode(JSON.stringify(state));
  const sig = secret ? toBase64Url(await hmac(secret, payload)) : "";
  return `${toBase64Url(payload)}.${sig}`;
}

/** Throws HttpError(400) for a malformed, tampered or mismatched cursor. */
export async function decodeCursor(
  cursor: string,
  secret: string | undefined,
  expect: { name: string; version: string },
): Promise<VulnsState> {
  const [body, sig, extra] = cursor.split(".");
  if (!body || sig === undefined || extra !== undefined) throw new HttpError(400, "Malformed cursor");
  let payload: Uint8Array;
  let state: VulnsState;
  try {
    payload = fromBase64Url(body);
    state = JSON.parse(dec.decode(payload)) as VulnsState;
  } catch {
    throw new HttpError(400, "Malformed cursor");
  }
  if (secret) {
    let given: Uint8Array;
    try {
      given = fromBase64Url(sig);
    } catch {
      throw new HttpError(400, "Invalid cursor signature");
    }
    if (!equalBytes(given, await hmac(secret, payload))) throw new HttpError(400, "Invalid cursor signature");
  } else {
    state = { ...state, trusted: false }; // cannot verify → never cached
  }
  if (state?.v !== 1 || state.name !== expect.name || state.version !== expect.version) {
    throw new HttpError(400, "Cursor does not match this package");
  }
  if (!Array.isArray(state.ids) || !Array.isArray(state.nodes) || typeof state.next !== "number") {
    throw new HttpError(400, "Malformed cursor");
  }
  return state;
}
