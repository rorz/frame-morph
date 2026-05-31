/**
 * Operation orchestration — turns a user-defined Operation (a selection + a
 * prompt) into independent single-frame edits via the ImageEngine.
 *
 * Edits are FRAME-BY-FRAME and independent: each selected frame is sent to the
 * model on its own with no cross-frame references. Multi-frame selections are
 * allowed but every frame is edited in isolation, so the results will NOT be
 * temporally consistent — that's an accepted limitation of the model. (Previous
 * "chain"/"anchor" consistency strategies were removed because the model does
 * not honour reference images reliably and produced worse, not better, output.)
 */

import type { ImageEngine } from "../ai/image.ts";
import { errInfo, log } from "../log.ts";
import { blendFramePng, resizeFramePng } from "../media/ffmpeg.ts";
import type { FrameEditResult, Operation } from "./types.ts";

const opLog = log.child({ sys: "op" });

interface RunContext {
  engine: ImageEngine;
  /** Load original frame bytes by 1-based index. */
  loadFrame: (index: number) => Promise<Uint8Array>;
  /** Persist an edited frame; returns its relative path. */
  saveEdit: (index: number, bytes: Uint8Array) => Promise<string>;
  /** Progress callback for SSE streaming. */
  onProgress?: (done: number, total: number, lastIndex: number) => void;
  /**
   * Exact output dimensions every edited frame must match (the source video's
   * resolution). The model doesn't reliably preserve size, so we force it.
   */
  width: number;
  height: number;
}

/**
 * Per-frame edit intensity (0..1) given the interlace ramp. Frames inside the
 * start ramp scale 0->1, frames inside the end ramp scale 1->0, the middle is
 * full strength. `pos` is 0-based position within the sorted selection.
 */
function interlaceWeight(op: Operation, pos: number, total: number): number {
  const start = Math.max(0, Math.floor(op.interlace?.start ?? 0));
  const end = Math.max(0, Math.floor(op.interlace?.end ?? 0));
  let w = 1;
  if (start > 0 && pos < start) {
    w = Math.min(w, (pos + 1) / (start + 1));
  }
  if (end > 0 && pos >= total - end) {
    const fromEnd = total - 1 - pos; // 0 at the very last frame
    w = Math.min(w, (fromEnd + 1) / (end + 1));
  }
  return w;
}

/** Retry transient failures (rate limits / 5xx) with exponential backoff. */
const MAX_ATTEMPTS = 5;
const BASE_DELAY_MS = 2000;

/**
 * Max frames edited at once. NOT unbounded — each frame holds a slow Vertex
 * fetch (~50s waiting for headers) plus an ffmpeg-Container call, and both
 * Workers' "6 simultaneous open connections per invocation" cap and the
 * Container pool (`max_instances` in wrangler.jsonc) make a full fan-out
 * serialize into slow, rate-limited waves instead of running in parallel.
 * Keep this at/under both ceilings (currently 5 container instances, 6 conns).
 */
const EDIT_CONCURRENCY = 5;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Run `task` over `items` with at most `limit` in flight at once, preserving
 * input order in the results. A fixed worker pool (the same pattern the ffmpeg
 * server uses for R2 uploads) — backpressure beats `Promise.all` here.
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const i = cursor++;
      results[i] = await task(items[i] as T, i);
    }
  };
  const workers = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}

function isTransient(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  // Vertex rate-limit / transient server errors.
  return /\b(429|RESOURCE_EXHAUSTED|503|502|500|UNAVAILABLE|deadline)\b/i.test(
    msg,
  );
}

/** Edit a single frame independently; never throws (failures -> error result). */
async function editFrame(
  op: Operation,
  ctx: RunContext,
  index: number,
  progress: { done: number; total: number },
  weight: number,
): Promise<FrameEditResult> {
  const startedAt = Date.now();
  opLog.info({ opId: op.id, index }, "frame: start");

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const src = await ctx.loadFrame(index);
      const out = await ctx.engine.editFrame({
        image: src,
        prompt: op.prompt,
        width: ctx.width,
        height: ctx.height,
      });
      // Force the edit back to the exact source resolution.
      const sized = await resizeFramePng(out.image, ctx.width, ctx.height);
      // Boundary interlace: fade the edit toward the original at the edges.
      const image = weight < 1 ? await blendFramePng(src, sized, weight) : sized;
      const path = await ctx.saveEdit(index, image);
      progress.done++;
      ctx.onProgress?.(progress.done, progress.total, index);
      opLog.info(
        { opId: op.id, index, attempt, ms: Date.now() - startedAt },
        "frame: ok",
      );
      return { index, path, status: "ok" };
    } catch (err) {
      const transient = isTransient(err);
      opLog.warn(
        {
          opId: op.id,
          index,
          attempt,
          transient,
          ...errInfo(err),
        },
        "frame: attempt failed",
      );
      if (transient && attempt < MAX_ATTEMPTS) {
        // Exponential backoff with jitter.
        const delay = BASE_DELAY_MS * 2 ** (attempt - 1) + Math.random() * 1000;
        opLog.info({ opId: op.id, index, attempt, delayMs: Math.round(delay) }, "frame: backing off");
        await sleep(delay);
        continue;
      }
      progress.done++;
      ctx.onProgress?.(progress.done, progress.total, index);
      opLog.error(
        { opId: op.id, index, attempts: attempt, ...errInfo(err) },
        "frame: failed (giving up)",
      );
      return {
        index,
        path: "",
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  // Unreachable, but satisfies the type checker.
  return { index, path: "", status: "error", error: "exhausted retries" };
}

/**
 * Edit every selected frame through a bounded worker pool. Each frame is an
 * independent Vertex call + ffmpeg-Container round-trip; firing all of them at
 * once doesn't make them parallel — it just queues against the Workers
 * 6-connection cap and the Container pool, so a big selection devolved into
 * slow waves that hammered Vertex quota (and melted local dev). We cap the
 * in-flight count at `EDIT_CONCURRENCY` and let per-frame retry/backoff absorb
 * the occasional rate limit. Wall-clock ~= ceil(frames / EDIT_CONCURRENCY) ×
 * one frame's time.
 */
export async function runOperation(
  op: Operation,
  ctx: RunContext,
): Promise<FrameEditResult[]> {
  const indices = [...op.selection.indices].sort((a, b) => a - b);
  const progress = { done: 0, total: indices.length };
  const weightByPos = indices.map((_, pos) =>
    interlaceWeight(op, pos, indices.length),
  );

  opLog.info(
    {
      opId: op.id,
      frames: indices.length,
      concurrency: EDIT_CONCURRENCY,
      prompt: op.prompt.slice(0, 80),
    },
    "operation: editing frames (bounded fan-out)",
  );

  const results = await mapWithConcurrency(
    indices,
    EDIT_CONCURRENCY,
    (idx, j) => editFrame(op, ctx, idx, progress, weightByPos[j] ?? 1),
  );

  const ok = results.filter((r) => r.status === "ok").length;
  opLog.info(
    { opId: op.id, ok, failed: results.length - ok },
    "operation: all frames settled",
  );
  return results.sort((a, b) => a.index - b.index);
}
