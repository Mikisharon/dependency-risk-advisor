/// <reference types="vite/client" />
interface ImportMetaEnv {
  /** Base URL of the Cloudflare Worker (no trailing slash). Public — not a secret. */
  readonly VITE_WORKER_URL?: string;
}
