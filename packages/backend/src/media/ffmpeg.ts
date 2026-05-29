/**
 * Media engine — thin, decoupled wrappers around the ffmpeg/ffprobe binaries.
 *
 * Nothing here knows about the AI engine or the HTTP layer. It speaks only in
 * file paths and `VideoMeta`. This is the module that would lift into a
 * Cloudflare Container (or any worker box) unchanged for a hosted v2.
 */

import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VideoMeta } from "../domain/types.ts";
import { env } from "../env.ts";

const FFMPEG = env.FFMPEG_PATH;
const FFPROBE = env.FFPROBE_PATH;

class FfmpegError extends Error {
  readonly code: number | null;
  readonly stderr: string;

  constructor(message: string, code: number | null, stderr: string) {
    super(message);
    this.name = "FfmpegError";
    this.code = code;
    this.stderr = stderr;
  }
}

interface RunResult {
  stdout: string;
  stderr: string;
}

async function run(bin: string, args: string[]): Promise<RunResult> {
  const proc = Bun.spawn([bin, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  if (code !== 0) {
    throw new FfmpegError(`${bin} exited with code ${code}`, code, stderr);
  }
  return { stdout, stderr };
}

/** Parse a fraction like "24/1" or "30000/1001" into a number. */
function parseFps(raw: string): number {
  const [num, den] = raw.split("/").map(Number);
  if (!(num && den)) return Number(raw) || 0;
  return num / den;
}

/** Probe a video for the metadata we care about. */
export async function probe(videoPath: string): Promise<VideoMeta> {
  const { stdout } = await run(FFPROBE, [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=width,height,r_frame_rate,nb_frames,codec_name:format=duration",
    "-of",
    "json",
    videoPath,
  ]);

  const json = JSON.parse(stdout) as {
    streams?: Array<{
      width?: number;
      height?: number;
      r_frame_rate?: string;
      nb_frames?: string;
      codec_name?: string;
    }>;
    format?: { duration?: string };
  };

  const stream = json.streams?.[0];
  if (!stream) {
    throw new FfmpegError("ffprobe found no video stream", 0, "");
  }

  const fps = parseFps(stream.r_frame_rate ?? "0/1");
  const durationSec = Number(json.format?.duration ?? 0);
  // nb_frames is unreliable for some containers; fall back to fps * duration.
  const reported = Number(stream.nb_frames ?? 0);
  const frameCount =
    reported > 0 ? reported : Math.round(fps * durationSec) || 0;

  return {
    width: stream.width ?? 0,
    height: stream.height ?? 0,
    fps,
    frameCount,
    durationSec,
    codec: stream.codec_name ?? "unknown",
  };
}

/**
 * Split a video into PNG frames named frame_0001.png ... in `outDir`.
 * Returns the number of frames written.
 */
export async function splitFrames(
  videoPath: string,
  outDir: string,
): Promise<number> {
  await Bun.$`mkdir -p ${outDir}`;
  await run(FFMPEG, [
    "-i",
    videoPath,
    "-y",
    // Keep PTS ordering; one PNG per frame.
    `${outDir}/frame_%04d.png`,
  ]);

  const glob = new Bun.Glob("frame_*.png");
  let count = 0;
  for await (const _ of glob.scan({ cwd: outDir })) count++;
  return count;
}

/** Generate a downscaled thumbnail filmstrip for fast UI scrubbing. */
export async function makeThumbnails(
  framesDir: string,
  outDir: string,
  height = 90,
): Promise<void> {
  await Bun.$`mkdir -p ${outDir}`;
  await run(FFMPEG, [
    "-i",
    `${framesDir}/frame_%04d.png`,
    "-y",
    "-vf",
    `scale=-1:${height}`,
    `${outDir}/thumb_%04d.png`,
  ]);
}

/**
 * Force-resize a PNG to exact `width`x`height`, ignoring aspect ratio (stretch).
 *
 * The Gemini edit path gives no pixel-exact size control, so models often return
 * a different resolution than the input. We resize the edit back to the source
 * frame's exact dimensions so every frame matches and the stitch never breaks.
 * No-op (returns input) if it already matches.
 */
export async function resizeFramePng(
  png: Uint8Array,
  width: number,
  height: number,
): Promise<Uint8Array> {
  if (!(width > 0 && height > 0)) return png;
  const tmp = join(tmpdir(), `fm-resize-${randomUUID()}`);
  const inPath = `${tmp}-in.png`;
  const outPath = `${tmp}-out.png`;
  try {
    await Bun.write(inPath, png);
    await run(FFMPEG, [
      "-i",
      inPath,
      "-y",
      // Exact target size; setsar=1 keeps square pixels.
      "-vf",
      `scale=${width}:${height},setsar=1`,
      "-frames:v",
      "1",
      outPath,
    ]);
    return await Bun.file(outPath).bytes();
  } finally {
    await Promise.all([
      Bun.file(inPath)
        .unlink()
        .catch(() => undefined),
      Bun.file(outPath)
        .unlink()
        .catch(() => undefined),
    ]);
  }
}

/**
 * Alpha-composite an edited frame over its original at `weight` (0..1) and
 * return the blended PNG bytes. weight=1 -> pure edit, weight=0 -> pure
 * original. Used to ramp an edit's intensity in/out at selection boundaries
 * ("interlace"), so a morph fades into and out of the surrounding footage.
 */
export async function blendFrames(
  originalPng: Uint8Array,
  editedPng: Uint8Array,
  weight: number,
): Promise<Uint8Array> {
  const w = Math.max(0, Math.min(1, weight));
  const tmp = join(tmpdir(), `fm-blend-${randomUUID()}`);
  const origPath = `${tmp}-a.png`;
  const editPath = `${tmp}-b.png`;
  const outPath = `${tmp}-out.png`;

  try {
    await Promise.all([
      Bun.write(origPath, originalPng),
      Bun.write(editPath, editedPng),
    ]);
    await run(FFMPEG, [
      "-i",
      origPath, // A: original (bottom)
      "-i",
      editPath, // B: edited (top)
      "-y",
      "-filter_complex",
      // Per-channel linear interpolation between original (A) and edit (B).
      `[0:v][1:v]blend=all_expr='A*(1-${w})+B*${w}'`,
      "-frames:v",
      "1",
      outPath,
    ]);
    return await Bun.file(outPath).bytes();
  } finally {
    await Promise.all([
      Bun.file(origPath)
        .unlink()
        .catch(() => undefined),
      Bun.file(editPath)
        .unlink()
        .catch(() => undefined),
      Bun.file(outPath)
        .unlink()
        .catch(() => undefined),
    ]);
  }
}

/**
 * Stitch a directory of frames back into a video at the given fps.
 * `pattern` is an ffmpeg input pattern, e.g. "frame_%04d.png".
 */
export async function stitchFrames(opts: {
  framesDir: string;
  pattern: string;
  fps: number;
  outPath: string;
  /** Optional source audio to mux back in. */
  audioFrom?: string;
}): Promise<void> {
  const { framesDir, pattern, fps, outPath, audioFrom } = opts;
  await Bun.$`mkdir -p ${outPath.substring(0, outPath.lastIndexOf("/"))}`;

  const args = ["-framerate", String(fps), "-i", `${framesDir}/${pattern}`];

  if (audioFrom) {
    args.push("-i", audioFrom, "-map", "0:v:0", "-map", "1:a:0?", "-shortest");
  }

  args.push(
    "-y",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-crf",
    "18",
    outPath,
  );

  await run(FFMPEG, args);
}
