/**
 * Vertex AI access — raw REST, Workers-compatible.
 *
 * The @ai-sdk/google-vertex provider authenticates by reading a credentials
 * FILE via google-auth-library, which doesn't work on Workers (no filesystem).
 * We call the Vertex REST API directly with a token minted from the inline
 * service-account JSON (see vertex-auth.ts), which we verified works for both
 * Nano Banana (generateContent) and Veo (predictLongRunning).
 *
 * Config is read lazily (after initEnv) so module load doesn't touch the env.
 */

import { env } from "../env.ts";
import { errInfo, log } from "../log.ts";
import { getAccessToken } from "./vertex-auth.ts";

export const AI_STUB = (): boolean => env.AI_STUB;
export const NANO_BANANA_MODEL = (): string => env.NANO_BANANA_MODEL;
export const VEO_MODEL = (): string => env.VEO_MODEL;

function host(location: string): string {
  return location === "global"
    ? "https://aiplatform.googleapis.com"
    : `https://${location}-aiplatform.googleapis.com`;
}

/** Full publisher-model URL for a Vertex REST method. */
export function vertexUrl(model: string, method: string): string {
  const project = env.GOOGLE_VERTEX_PROJECT;
  const location = env.GOOGLE_VERTEX_LOCATION;
  return `${host(location)}/v1/projects/${project}/locations/${location}/publishers/google/models/${model}:${method}`;
}

/** POST JSON to a Vertex REST endpoint with a freshly-minted SA token. */
export async function vertexPost(
  model: string,
  method: string,
  body: unknown,
): Promise<unknown> {
  const startedAt = Date.now();
  let token: string;
  try {
    token = await getAccessToken(env.GOOGLE_SA_JSON);
  } catch (err) {
    log.error(
      { sys: "vertex", model, method, ...errInfo(err) },
      "vertex: token mint failed",
    );
    throw err;
  }

  log.debug({ sys: "vertex", model, method }, "vertex: request");
  const res = await fetch(vertexUrl(model, method), {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const ms = Date.now() - startedAt;

  if (!res.ok) {
    const text = await res.text();
    log.error(
      { sys: "vertex", model, method, status: res.status, ms, body: text.slice(0, 400) },
      "vertex: error response",
    );
    throw new Error(`Vertex ${model}:${method} ${res.status}: ${text.slice(0, 400)}`);
  }
  log.debug({ sys: "vertex", model, method, status: res.status, ms }, "vertex: ok");
  return res.json();
}
