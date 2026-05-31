/**
 * Shared structured logger — Workers-safe (plain console JSON).
 *
 * Cloudflare's observability ingests structured console output, so we emit one
 * JSON object per line. The API mirrors the old pino surface so call sites stay
 * unchanged: `log.child({ ... })` tags a sub-system, and `log.info(obj, msg)` /
 * `debug` / `warn` / `error` log a message with structured context.
 */

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };

// Workers have no process.env at module load in the same way; default to "info".
// (LOG_LEVEL from the binding can be applied per-request via `setLevel`.)
let threshold: number = ORDER.info;

export function setLevel(level: string): void {
  if (level in ORDER) threshold = ORDER[level as Level];
}

class Logger {
  constructor(private readonly bindings: Record<string, unknown> = {}) {}

  child(bindings: Record<string, unknown>): Logger {
    return new Logger({ ...this.bindings, ...bindings });
  }

  private emit(level: Level, obj: unknown, msg?: string): void {
    if (ORDER[level] < threshold) return;
    let context: Record<string, unknown>;
    let message = msg;
    if (typeof obj === "string") {
      message = obj;
      context = {};
    } else {
      context = (obj as Record<string, unknown>) ?? {};
    }
    const line = {
      level,
      time: new Date().toISOString(),
      msg: message,
      ...this.bindings,
      ...context,
    };
    const out = level === "error" || level === "warn" ? console.error : console.log;
    out(JSON.stringify(line));
  }

  debug(obj: unknown, msg?: string): void {
    this.emit("debug", obj, msg);
  }
  info(obj: unknown, msg?: string): void {
    this.emit("info", obj, msg);
  }
  warn(obj: unknown, msg?: string): void {
    this.emit("warn", obj, msg);
  }
  error(obj: unknown, msg?: string): void {
    this.emit("error", obj, msg);
  }
}

export const log = new Logger();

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
