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
import { blendFrames, resizeFramePng } from "../media/ffmpeg.ts";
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

/** Concurrency cap so a big selection doesn't hammer the API all at once. */
const MAX_CONCURRENCY = 4;

/** Edit a single frame independently; never throws (failures -> error result). */
async function editFrame(
  op: Operation,
  ctx: RunContext,
  index: number,
  progress: { done: number; total: number },
  weight: number,
): Promise<FrameEditResult> {
  try {
    const src = await ctx.loadFrame(index);
    const out = await ctx.engine.editFrame({
      image: src,
      prompt: op.prompt,
      width: ctx.width,
      height: ctx.height,
    });
    // Force the edit back to the exact source resolution so frames stay uniform.
    const sized = await resizeFramePng(out.image, ctx.width, ctx.height);
    // Boundary interlace: fade the edit toward the original at the edges.
    const image = weight < 1 ? await blendFrames(src, sized, weight) : sized;
    const path = await ctx.saveEdit(index, image);
    progress.done++;
    ctx.onProgress?.(progress.done, progress.total, index);
    return { index, path, status: "ok" };
  } catch (err) {
    progress.done++;
    ctx.onProgress?.(progress.done, progress.total, index);
    opLog.error({ opId: op.id, index, ...errInfo(err) }, "frame edit failed");
    return {
      index,
      path: "",
      status: "error",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Edit every selected frame independently, in bounded-concurrency batches. */
export async function runOperation(
  op: Operation,
  ctx: RunContext,
): Promise<FrameEditResult[]> {
  const indices = [...op.selection.indices].sort((a, b) => a - b);
  const progress = { done: 0, total: indices.length };
  const weightByPos = indices.map((_, pos) =>
    interlaceWeight(op, pos, indices.length),
  );

  const results: FrameEditResult[] = [];
  for (let i = 0; i < indices.length; i += MAX_CONCURRENCY) {
    const batch = indices.slice(i, i + MAX_CONCURRENCY);
    const settled = await Promise.all(
      batch.map((idx, j) =>
        editFrame(op, ctx, idx, progress, weightByPos[i + j] ?? 1),
      ),
    );
    results.push(...settled);
  }
  return results.sort((a, b) => a.index - b.index);
}
