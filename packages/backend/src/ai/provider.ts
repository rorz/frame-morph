/**
 * Vertex AI provider — configured once, shared by the image + video engines.
 *
 * Auth: service-account JSON via GOOGLE_APPLICATION_CREDENTIALS, plus
 * GOOGLE_VERTEX_PROJECT and GOOGLE_VERTEX_LOCATION. The @ai-sdk/google-vertex
 * provider reads these from the environment automatically.
 */

import { createVertex } from "@ai-sdk/google-vertex";
import { env } from "../env.ts";

export const NANO_BANANA_MODEL = env.NANO_BANANA_MODEL;
export const VEO_MODEL = env.VEO_MODEL;

export const AI_STUB = env.AI_STUB;

export const vertex = createVertex({
  project: env.GOOGLE_VERTEX_PROJECT,
  location: env.GOOGLE_VERTEX_LOCATION,
});
