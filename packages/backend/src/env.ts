/**
 * Hardened, validated environment — fail fast at startup.
 *
 * Using @t3-oss/env-core (framework-agnostic) + Zod so a misconfigured Vertex
 * setup throws a clear error on boot rather than deep inside a Veo/Nano Banana
 * call. Vertex credentials are only required when AI_STUB is off.
 */

import { createEnv } from "@t3-oss/env-core";
import { z } from "zod";

const AI_STUB = process.env.AI_STUB === "true";

/** When live (not stubbed), Vertex credentials are mandatory. */
const requiredWhenLive = (schema: z.ZodString) =>
  AI_STUB ? schema.optional() : schema.min(1);

export const env = createEnv({
  server: {
    // --- Server ---
    BACKEND_PORT: z.coerce.number().int().positive().default(8787),
    DATA_DIR: z.string().min(1).default("./data"),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),

    // --- AI toggle ---
    AI_STUB: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),

    // --- Vertex AI ---
    GOOGLE_VERTEX_PROJECT: requiredWhenLive(z.string()),
    GOOGLE_VERTEX_LOCATION: z.string().min(1).default("us-central1"),
    GOOGLE_APPLICATION_CREDENTIALS: requiredWhenLive(z.string()),

    // --- Model IDs ---
    NANO_BANANA_MODEL: z.string().min(1).default("gemini-2.5-flash-image"),
    VEO_MODEL: z.string().min(1).default("veo-3.1-generate-preview"),

    // --- Binaries (optional overrides) ---
    FFMPEG_PATH: z.string().min(1).default("ffmpeg"),
    FFPROBE_PATH: z.string().min(1).default("ffprobe"),
  },
  runtimeEnv: process.env,
  emptyStringAsUndefined: true,
  onValidationError: (issues) => {
    console.error("\n[frame-morph] Invalid environment configuration:\n");
    for (const issue of issues) {
      console.error(`  - ${issue.path?.join(".")}: ${issue.message}`);
    }
    console.error(
      "\nFix your .env (see .env.example). To run without Vertex, set AI_STUB=true.\n",
    );
    throw new Error("Invalid environment");
  },
});
