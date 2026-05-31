/**
 * ffmpeg/ffprobe HTTP service (the FrameMorph media Container).
 *
 * Key-based protocol: the Worker sends small JSON jobs referencing R2 keys plus
 * a `callbackBase` + `token`. This service streams inputs FROM and outputs TO
 * the Worker's /internal/r2/<key> routes, so large frame sets never cross the
 * Worker/DO RPC boundary (which is capped at 32 MiB).
 *
 * Endpoints (POST JSON unless noted):
 *   GET  /health
 *   /probe        { srcKey } -> VideoMeta
 *   /split        { srcKey, framePrefix } -> { count }   (writes frames to R2)
 *   /thumbnails   { framePrefix, thumbPrefix, count, height } -> { ok }
 *   /stitch       { frameKeys[], outKey, fps, audioKey? } -> { ok }
 *   /resize-bytes ?w=&h=  (PNG body) -> PNG               (single small frame)
 *   /blend-bytes  ?weight= ([4 len][orig][edit] body) -> PNG
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.PORT || 8080);

function run(bin, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args);
    let stdout = Buffer.alloc(0);
    let stderr = "";
    p.stdout.on("data", (d) => {
      stdout = Buffer.concat([stdout, d]);
    });
    p.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    p.on("close", (code) =>
      code === 0
        ? resolve({ stdout, stderr })
        : reject(new Error(`${bin} exited ${code}: ${stderr.slice(0, 500)}`)),
    );
    p.on("error", reject);
  });
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}
const readJson = async (req) => JSON.parse((await readBody(req)).toString());

const pad = (n) => String(n).padStart(4, "0");
const parseFps = (raw) => {
  const [n, d] = String(raw).split("/").map(Number);
  return n && d ? n / d : Number(raw) || 0;
};

/* ---- R2 I/O via the Worker callback ---- */

function r2Url(job, key) {
  return `${job.callbackBase}/internal/r2/${encodeURIComponent(key)}`;
}
async function r2Get(job, key) {
  const res = await fetch(r2Url(job, key), {
    headers: { authorization: `Bearer ${job.token}` },
  });
  if (!res.ok) throw new Error(`r2 get ${key} -> ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
async function r2Put(job, key, buf, contentType = "application/octet-stream") {
  const res = await fetch(r2Url(job, key), {
    method: "PUT",
    headers: { authorization: `Bearer ${job.token}`, "content-type": contentType },
    body: buf,
  });
  if (!res.ok) throw new Error(`r2 put ${key} -> ${res.status}`);
}

async function withTmp(fn) {
  const dir = await mkdtemp(join(tmpdir(), "fm-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const json = (res, code, obj) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
};
const png = (res, buf) => {
  res.writeHead(200, { "content-type": "image/png" });
  res.end(buf);
};

/* ---- handlers ---- */

const handlers = {
  async probe(req, res) {
    const job = await readJson(req);
    await withTmp(async (dir) => {
      const inPath = join(dir, "in");
      await writeFile(inPath, await r2Get(job, job.srcKey));
      const { stdout } = await run("ffprobe", [
        "-v", "error", "-select_streams", "v:0",
        "-show_entries",
        "stream=width,height,r_frame_rate,nb_frames,codec_name:format=duration",
        "-of", "json", inPath,
      ]);
      const d = JSON.parse(stdout.toString());
      const s = d.streams?.[0] ?? {};
      const fps = parseFps(s.r_frame_rate ?? "0/1");
      const durationSec = Number(d.format?.duration ?? 0);
      const reported = Number(s.nb_frames ?? 0);
      json(res, 200, {
        width: s.width ?? 0,
        height: s.height ?? 0,
        fps,
        frameCount: reported > 0 ? reported : Math.round(fps * durationSec) || 0,
        durationSec,
        codec: s.codec_name ?? "unknown",
      });
    });
  },

  async split(req, res) {
    const job = await readJson(req);
    await withTmp(async (dir) => {
      const inPath = join(dir, "in");
      await writeFile(inPath, await r2Get(job, job.srcKey));
      await run("ffmpeg", ["-i", inPath, "-y", join(dir, "frame_%04d.png")]);
      const files = (await readdir(dir)).filter((f) => f.startsWith("frame_")).sort();
      // Upload frames to R2 (bounded concurrency).
      let i = 0;
      const worker = async () => {
        while (i < files.length) {
          const idx = i++;
          const buf = await readFile(join(dir, files[idx]));
          await r2Put(job, `${job.framePrefix}${files[idx]}`, buf, "image/png");
        }
      };
      await Promise.all(Array.from({ length: 6 }, worker));
      json(res, 200, { count: files.length });
    });
  },

  async thumbnails(req, res) {
    const job = await readJson(req);
    const height = job.height ?? 90;
    await withTmp(async (dir) => {
      // Pull frames, build thumbs, push back.
      for (let n = 1; n <= job.count; n++) {
        const buf = await r2Get(job, `${job.framePrefix}frame_${pad(n)}.png`);
        await writeFile(join(dir, `frame_${pad(n)}.png`), buf);
      }
      await run("ffmpeg", [
        "-i", join(dir, "frame_%04d.png"), "-y",
        "-vf", `scale=-1:${height}`, join(dir, "thumb_%04d.png"),
      ]);
      const thumbs = (await readdir(dir)).filter((f) => f.startsWith("thumb_")).sort();
      let i = 0;
      const worker = async () => {
        while (i < thumbs.length) {
          const idx = i++;
          const buf = await readFile(join(dir, thumbs[idx]));
          await r2Put(job, `${job.thumbPrefix}${thumbs[idx]}`, buf, "image/png");
        }
      };
      await Promise.all(Array.from({ length: 6 }, worker));
      json(res, 200, { ok: true });
    });
  },

  async stitch(req, res) {
    const job = await readJson(req);
    await withTmp(async (dir) => {
      // Pull frames in order, renumbered for ffmpeg's %04d input.
      for (let n = 0; n < job.frameKeys.length; n++) {
        const buf = await r2Get(job, job.frameKeys[n]);
        await writeFile(join(dir, `f_${pad(n + 1)}.png`), buf);
      }
      const args = ["-framerate", String(job.fps), "-i", join(dir, "f_%04d.png")];
      if (job.audioKey) {
        const audio = await r2Get(job, job.audioKey);
        const aPath = join(dir, "audio");
        await writeFile(aPath, audio);
        args.push("-i", aPath, "-map", "0:v:0", "-map", "1:a:0?", "-shortest");
      }
      const out = join(dir, "out.mp4");
      args.push("-y", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", out);
      await run("ffmpeg", args);
      await r2Put(job, job.outKey, await readFile(out), "video/mp4");
      json(res, 200, { ok: true });
    });
  },

  async "resize-bytes"(req, res, url) {
    const w = Number(url.searchParams.get("w"));
    const h = Number(url.searchParams.get("h"));
    const input = await readBody(req);
    if (!(w > 0 && h > 0)) return png(res, input);
    await withTmp(async (dir) => {
      const inP = join(dir, "in.png");
      const outP = join(dir, "out.png");
      await writeFile(inP, input);
      await run("ffmpeg", [
        "-i", inP, "-y", "-vf", `scale=${w}:${h},setsar=1`, "-frames:v", "1", outP,
      ]);
      png(res, await readFile(outP));
    });
  },

  async "blend-bytes"(req, res, url) {
    const weight = Math.max(0, Math.min(1, Number(url.searchParams.get("weight"))));
    const body = await readBody(req);
    const origLen = body.readUInt32BE(0);
    const orig = body.subarray(4, 4 + origLen);
    const edit = body.subarray(4 + origLen);
    await withTmp(async (dir) => {
      const a = join(dir, "a.png");
      const b = join(dir, "b.png");
      const out = join(dir, "out.png");
      await writeFile(a, orig);
      await writeFile(b, edit);
      await run("ffmpeg", [
        "-i", a, "-i", b, "-y",
        "-filter_complex", `[0:v][1:v]blend=all_expr='A*(1-${weight})+B*${weight}'`,
        "-frames:v", "1", out,
      ]);
      png(res, await readFile(out));
    });
  },
};

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    if (url.pathname === "/health") return json(res, 200, { ok: true });
    const handler = handlers[url.pathname.slice(1)];
    if (!handler || req.method !== "POST") return json(res, 404, { error: "not found" });
    await handler(req, res, url);
  } catch (err) {
    json(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
}).listen(PORT, () => console.log(`[ffmpeg] listening on :${PORT}`));
