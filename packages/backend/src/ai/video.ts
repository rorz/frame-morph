/**
 * Video engine — Veo 3.1 generation.
 *
 * Veo is a long-running operation: submit -> poll -> fetch. The AI SDK's
 * `experimental_generateVideo` + the Vertex provider hide the entire poll loop
 * (poll interval/timeout are tunable via providerOptions). If SDK video support
 * regresses, only this file changes; callers are unaffected.
 */

import { experimental_generateVideo as generateVideo } from "ai";
import { errInfo, log } from "../log.ts";
import { AI_STUB, VEO_MODEL, vertex } from "./provider.ts";

const videoLog = log.child({ sys: "video", model: VEO_MODEL });

interface GenerateVideoInput {
  prompt: string;
  /** Optional first-frame image to condition generation on. */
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

const stubEngine: VideoEngine = {
  generateVideo() {
    return Promise.reject(
      new Error(
        "AI_STUB is enabled: Veo generation is disabled. Upload a video instead.",
      ),
    );
  },
};

const vertexEngine: VideoEngine = {
  async generateVideo({ prompt, aspectRatio = "16:9", durationSeconds }) {
    videoLog.info(
      { promptChars: prompt.length, aspectRatio, durationSeconds },
      "generateVideo: submitting to Veo",
    );
    const startedAt = Date.now();
    try {
      const result = await generateVideo({
        model: vertex.video(VEO_MODEL),
        prompt,
        aspectRatio,
        ...(durationSeconds ? { duration: durationSeconds } : {}),
      });

      const file = result.videos[0] ?? result.video;
      if (!file) {
        videoLog.error(
          { warnings: result.warnings },
          "generateVideo: Veo returned no video",
        );
        throw new Error("Veo returned no video");
      }

      videoLog.info(
        {
          bytes: file.uint8Array.length,
          mediaType: file.mediaType,
          ms: Date.now() - startedAt,
        },
        "generateVideo: ok",
      );
      return { video: file.uint8Array, mediaType: file.mediaType };
    } catch (err) {
      videoLog.error(
        { ...errInfo(err), ms: Date.now() - startedAt },
        "generateVideo: Veo call failed",
      );
      throw err;
    }
  },
};

export const videoEngine: VideoEngine = AI_STUB ? stubEngine : vertexEngine;
