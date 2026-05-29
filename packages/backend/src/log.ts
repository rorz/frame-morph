/**
 * Shared structured logger (pino).
 *
 * Pretty-printed in dev for readability; set LOG_LEVEL=debug (or trace) to see
 * per-frame model calls and full error objects. Use `log.child({ ... })` to
 * tag a sub-system (e.g. `image`, `video`, `op`, `group`) so related lines are
 * easy to filter.
 */

import { pino } from "pino";
import { env } from "./env.ts";

export const log = pino({
  level: env.LOG_LEVEL,
  transport: {
    target: "pino-pretty",
    options: {
      colorize: true,
      translateTime: "HH:MM:ss.l",
      ignore: "pid,hostname",
    },
  },
});

/** Normalise unknown thrown values into a structured, fully-logged shape. */
export function errInfo(err: unknown): {
  message: string;
  name?: string;
  stack?: string;
  cause?: unknown;
} {
  if (err instanceof Error) {
    return {
      message: err.message,
      name: err.name,
      stack: err.stack,
      cause: (err as { cause?: unknown }).cause,
    };
  }
  return { message: String(err) };
}
