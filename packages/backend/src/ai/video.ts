/**
 * Video engine — Veo generation via raw Vertex REST (Workers-compatible).
 *
 * Veo is a long-running operation: `predictLongRunning` returns an operation
 * name, which we poll via `fetchPredictOperation` until `done`. The result
 * carries the video as base64 (or a GCS URI; we use inline bytes).
 */

import { errInfo, log } from "../log.ts";
import { AI_STUB, VEO_MODEL, vertexPost } from "./provider.ts";

const videoLog = log.child({ sys: "video" });

interface GenerateVideoInput {
  prompt: string;
  image?: Uint8Array;
  aspectRatio?: "16:9" | "9:16";
  durationSeconds?: number;
}

interface GenerateVideoOutput {
  video: Uint8Array;
  mediaType: string;
}

interface VideoEngine {
  generateVideo(input: GenerateVideoInput): Promise<GenerateVideoOutput>;
}

const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const POLL_INTERVAL_MS = 8000;
const POLL_TIMEOUT_MS = 6 * 60 * 1000; // 6 minutes

interface VeoOperation {
  name?: string;
  done?: boolean;
  error?: { message?: string };
  response?: {
    videos?: Array<{ bytesBase64Encoded?: string; mimeType?: string }>;
    generatedSamples?: Array<{
      video?: { bytesBase64Encoded?: string; mimeType?: string };
    }>;
  };
}

const vertexEngine: VideoEngine = {
  async generateVideo({ prompt, aspectRatio = "16:9", durationSeconds }) {
    if (AI_STUB()) {
      throw new Error(
        "AI_STUB is enabled: Veo generation is disabled. Upload a video instead.",
      );
    }
    videoLog.info(
      { promptChars: prompt.length, aspectRatio, durationSeconds },
      "generateVideo: submitting to Veo",
    );
    const startedAt = Date.now();
    try {
      const submit = (await vertexPost(VEO_MODEL(), "predictLongRunning", {
        instances: [{ prompt }],
        parameters: {
          aspectRatio,
          sampleCount: 1,
          ...(durationSeconds ? { durationSeconds } : {}),
        },
      })) as VeoOperation;

      const opName = submit.name;
      if (!opName) throw new Error("Veo submit returned no operation name");

      // Poll until done.
      let op: VeoOperation = submit;
      while (!op.done) {
        if (Date.now() - startedAt > POLL_TIMEOUT_MS) {
          throw new Error("Veo generation timed out");
        }
        await sleep(POLL_INTERVAL_MS);
        op = (await vertexPost(VEO_MODEL(), "fetchPredictOperation", {
          operationName: opName,
        })) as VeoOperation;
      }

      if (op.error) {
        throw new Error(`Veo failed: ${op.error.message ?? "unknown"}`);
      }

      const sample =
        op.response?.videos?.[0] ??
        op.response?.generatedSamples?.[0]?.video;
      if (!sample?.bytesBase64Encoded) {
        videoLog.error(
          { hasResponse: !!op.response },
          "generateVideo: Veo returned no video",
        );
        throw new Error("Veo returned no video");
      }

      const video = fromB64(sample.bytesBase64Encoded);
      videoLog.info(
        {
          bytes: video.length,
          mediaType: sample.mimeType ?? "video/mp4",
          ms: Date.now() - startedAt,
        },
        "generateVideo: ok",
      );
      return { video, mediaType: sample.mimeType ?? "video/mp4" };
    } catch (err) {
      videoLog.error(
        { ...errInfo(err), ms: Date.now() - startedAt },
        "generateVideo: Veo call failed",
      );
      throw err;
    }
  },
};

export const videoEngine: VideoEngine = vertexEngine;
