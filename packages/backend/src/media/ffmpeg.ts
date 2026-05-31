/**
 * Media engine — drives the ffmpeg Container with KEY-based jobs.
 *
 * Bytes never cross the Worker/DO boundary (which is capped at 32 MiB RPC).
 * Instead the Worker sends the Container small JSON jobs referencing R2 keys
 * plus a callback base URL + token; the Container streams inputs from, and
 * outputs to, the Worker's /internal/r2/<key> routes. This stays under all
 * limits and works identically in `wrangler dev` (Miniflare) and production.
 */

import type { VideoMeta } from "../domain/types.ts";
import type { FfmpegContainer } from "./container.ts";

interface FfmpegConfig {
  binding: DurableObjectNamespace<FfmpegContainer>;
  /** Base URL the Container uses to reach the Worker's /internal/r2 routes. */
  callbackBase: string;
  /** Bearer token guarding those routes. */
  token: string;
}

let cfg: FfmpegConfig | null = null;

export function initFfmpeg(c: FfmpegConfig): void {
  cfg = c;
}

class FfmpegError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FfmpegError";
  }
}

/** Common job envelope sent to every Container endpoint. */
function envelope(extra: Record<string, unknown>): string {
  if (!cfg) throw new FfmpegError("ffmpeg accessed before initFfmpeg()");
  return JSON.stringify({
    callbackBase: cfg.callbackBase,
    token: cfg.token,
    ...extra,
  });
}

/** POST a JSON job to the Container via the DO's ready-guaranteed `run`. */
async function call(path: string, body: string): Promise<unknown> {
  if (!cfg) throw new FfmpegError("ffmpeg accessed before initFfmpeg()");
  const stub = cfg.binding.get(cfg.binding.idFromName("ffmpeg"));
  const res = await stub.run(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  if (!res.ok) {
    throw new FfmpegError(
      `ffmpeg ${path} -> ${res.status}: ${(await res.text()).slice(0, 400)}`,
    );
  }
  return res.json();
}

/** Probe a source video (already in R2) for metadata. */
export async function probe(srcKey: string): Promise<VideoMeta> {
  return (await call("/probe", envelope({ srcKey }))) as VideoMeta;
}

/**
 * Split a source video into PNG frames written to R2 under `framePrefix`
 * (e.g. "projects/<id>/frames/"). Returns the number of frames written.
 */
export async function splitFrames(
  srcKey: string,
  framePrefix: string,
): Promise<number> {
  const r = (await call("/split", envelope({ srcKey, framePrefix }))) as {
    count: number;
  };
  return r.count;
}

/** Generate thumbnails for frames under `framePrefix` -> `thumbPrefix`. */
export async function makeThumbnails(
  framePrefix: string,
  thumbPrefix: string,
  count: number,
  height = 90,
): Promise<void> {
  await call(
    "/thumbnails",
    envelope({ framePrefix, thumbPrefix, count, height }),
  );
}

/** Resize an R2 PNG to exact dimensions, writing to `outKey`. */
export async function resizeFrame(
  srcKey: string,
  outKey: string,
  width: number,
  height: number,
): Promise<void> {
  await call("/resize", envelope({ srcKey, outKey, width, height }));
}

/** Alpha-blend edited over original (both in R2) at weight -> outKey. */
export async function blendFrames(
  originalKey: string,
  editedKey: string,
  outKey: string,
  weight: number,
): Promise<void> {
  await call(
    "/blend",
    envelope({ originalKey, editedKey, outKey, weight }),
  );
}

/** Stitch ordered frame keys into an mp4 at `outKey` (optional audio key). */
export async function stitchFrames(opts: {
  frameKeys: string[];
  outKey: string;
  fps: number;
  audioKey?: string;
}): Promise<void> {
  await call("/stitch", envelope(opts));
}

/* ---- Small single-frame byte ops (safe under the 32MiB RPC cap) ---- */
// Used by the per-frame edit path, where each PNG is a few MB. These pass bytes
// directly (no R2 round-trip) for low latency. NOT for bulk frame sets.

async function callBytes(
  path: string,
  body: ArrayBuffer,
  contentType = "application/octet-stream",
): Promise<Uint8Array> {
  if (!cfg) throw new FfmpegError("ffmpeg accessed before initFfmpeg()");
  const stub = cfg.binding.get(cfg.binding.idFromName("ffmpeg"));
  const res = await stub.run(path, {
    method: "POST",
    headers: { "content-type": contentType },
    body,
  });
  if (!res.ok) {
    throw new FfmpegError(
      `ffmpeg ${path} -> ${res.status}: ${(await res.text()).slice(0, 400)}`,
    );
  }
  return new Uint8Array(await res.arrayBuffer());
}

const toBuf = (b: Uint8Array): ArrayBuffer =>
  b.byteOffset === 0 && b.byteLength === b.buffer.byteLength
    ? (b.buffer as ArrayBuffer)
    : (b.slice().buffer as ArrayBuffer);

/** Resize a single PNG (bytes in, bytes out) to exact dimensions. */
export async function resizeFramePng(
  png: Uint8Array,
  width: number,
  height: number,
): Promise<Uint8Array> {
  if (!(width > 0 && height > 0)) return png;
  return callBytes(`/resize-bytes?w=${width}&h=${height}`, toBuf(png), "image/png");
}

/** Alpha-blend two single PNGs (bytes) at weight; returns blended bytes. */
export async function blendFramePng(
  original: Uint8Array,
  edited: Uint8Array,
  weight: number,
): Promise<Uint8Array> {
  const w = Math.max(0, Math.min(1, weight));
  // Pack both PNGs into one body: [4-byte origLen][orig][edited].
  const head = new Uint8Array(4);
  new DataView(head.buffer).setUint32(0, original.length);
  const body = new Uint8Array(4 + original.length + edited.length);
  body.set(head, 0);
  body.set(original, 4);
  body.set(edited, 4 + original.length);
  return callBytes(`/blend-bytes?weight=${w}`, toBuf(body), "application/octet-stream");
}
