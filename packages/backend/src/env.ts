/**
 * Resolved configuration, sourced from the Worker `Env` binding.
 *
 * Workers receive config via the `env` argument on each handler, not
 * `process.env`. We initialise a module-scoped `config` once from that binding
 * (env bindings are stable across requests — not request-scoped state) so the
 * rest of the codebase can keep importing `{ env }` unchanged.
 */

import { setLevel } from "./log.ts";

export interface Config {
  GOOGLE_VERTEX_PROJECT: string;
  GOOGLE_VERTEX_LOCATION: string;
  /** Service-account JSON (string) used to mint Vertex access tokens. */
  GOOGLE_SA_JSON: string;
  NANO_BANANA_MODEL: string;
  VEO_MODEL: string;
  AI_STUB: boolean;
  LOG_LEVEL: string;
}

let config: Config | null = null;

/** Initialise config from the Worker env binding (idempotent). */
export function initEnv(workerEnv: Env): void {
  if (config) return;
  const aiStub = String(workerEnv.AI_STUB) === "true";
  config = {
    GOOGLE_VERTEX_PROJECT: workerEnv.GOOGLE_VERTEX_PROJECT,
    GOOGLE_VERTEX_LOCATION: workerEnv.GOOGLE_VERTEX_LOCATION,
    GOOGLE_SA_JSON: workerEnv.GOOGLE_SA_JSON,
    NANO_BANANA_MODEL: workerEnv.NANO_BANANA_MODEL,
    VEO_MODEL: workerEnv.VEO_MODEL,
    AI_STUB: aiStub,
    LOG_LEVEL: workerEnv.LOG_LEVEL,
  };
  setLevel(workerEnv.LOG_LEVEL);
  if (!(aiStub || config.GOOGLE_SA_JSON)) {
    throw new Error(
      "Invalid environment: GOOGLE_SA_JSON required when AI_STUB is not 'true'",
    );
  }
}

/** Access resolved config. Throws if accessed before `initEnv`. */
export const env = new Proxy({} as Config, {
  get(_target, prop: string) {
    if (!config) throw new Error("env accessed before initEnv()");
    return config[prop as keyof Config];
  },
});

/**
 * Shared bearer token for the Worker<->Container internal R2 routes. Derived
 * from the SA secret (already private) so we don't add another binding; stable
 * per deployment. The Worker hands it to the Container in each job and verifies
 * it on the /internal/r2 routes.
 */
let cachedToken: string | null = null;
export async function internalTokenAsync(): Promise<string> {
  if (cachedToken) return cachedToken;
  const data = new TextEncoder().encode(`fm-internal:${env.GOOGLE_SA_JSON}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  cachedToken = [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 32);
  return cachedToken;
}
