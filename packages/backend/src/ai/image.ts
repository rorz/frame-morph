/**
 * Image engine — Nano Banana 2 (Gemini image) frame editing.
 *
 * Each frame is edited independently: one source image + the text instruction,
 * returning the edited image in `result.files`. We pin the response to an image
 * modality and the source aspect ratio so the model edits in place rather than
 * reframing or replying conversationally.
 */

import { generateText } from "ai";
import { errInfo, log } from "../log.ts";
import { AI_STUB, NANO_BANANA_MODEL, vertex } from "./provider.ts";

const imageLog = log.child({ sys: "image", model: NANO_BANANA_MODEL });

/** Concrete-pixel size instruction. Stating exact W×H works far better than
 * "same as input" (this is what reliably holds resolution in AI Studio too). */
function sizeInstruction(width?: number, height?: number): string {
  if (width && height) {
    return ` The output image canvas MUST be exactly ${width}×${height} pixels — the same resolution and aspect ratio as the input. Do not pad, letterbox, or rescale the canvas.`;
  }
  return " The output image canvas must keep the exact same resolution and aspect ratio as the input. Do not pad, letterbox, or rescale the canvas.";
}

/** Gemini imageConfig only accepts a fixed set of aspect ratios; pick the
 * closest to the source so the model doesn't reframe to its own default. */
const SUPPORTED_RATIOS: [string, number][] = [
  ["1:1", 1],
  ["2:3", 2 / 3],
  ["3:2", 3 / 2],
  ["3:4", 3 / 4],
  ["4:3", 4 / 3],
  ["4:5", 4 / 5],
  ["5:4", 5 / 4],
  ["9:16", 9 / 16],
  ["16:9", 16 / 9],
  ["21:9", 21 / 9],
];

function nearestAspectRatio(
  width?: number,
  height?: number,
): string | undefined {
  if (!(width && height)) return undefined;
  const target = width / height;
  let best = SUPPORTED_RATIOS[0]!;
  for (const r of SUPPORTED_RATIOS) {
    if (Math.abs(r[1] - target) < Math.abs(best[1] - target)) best = r;
  }
  return best[0];
}

export interface EditFrameInput {
  /** Raw bytes of the frame to edit. */
  image: Uint8Array;
  /** The edit instruction. */
  prompt: string;
  mediaType?: string;
  /** Exact target output dimensions (the source video resolution). */
  width?: number;
  height?: number;
}

export interface EditFrameOutput {
  image: Uint8Array;
  mediaType: string;
}

export interface ImageEngine {
  editFrame(input: EditFrameInput): Promise<EditFrameOutput>;
}

/** Stub engine: returns the input image unchanged. For offline end-to-end runs. */
const stubEngine: ImageEngine = {
  editFrame({ image, mediaType }) {
    return Promise.resolve({ image, mediaType: mediaType ?? "image/png" });
  },
};

const vertexEngine: ImageEngine = {
  async editFrame({ image, prompt, mediaType = "image/png", width, height }) {
    imageLog.debug(
      { promptChars: prompt.length, mediaType },
      "editFrame: requesting",
    );
    const startedAt = Date.now();
    try {
      const aspectRatio = nearestAspectRatio(width, height);
      const result = await generateText({
        model: vertex(NANO_BANANA_MODEL),
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `Apply this edit to the image: ${prompt}${sizeInstruction(width, height)}`,
              },
              { type: "image", image, mediaType },
            ],
          },
        ],
        providerOptions: {
          google: {
            // Force an image response (not a chat reply) and pin the output
            // aspect ratio so the model can't reframe to its own default.
            responseModalities: ["IMAGE"],
            ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}),
          },
        },
      });

      const file = result.files.find((f) => f.mediaType.startsWith("image/"));
      if (!file) {
        imageLog.error(
          {
            files: result.files.map((f) => f.mediaType),
            finishReason: result.finishReason,
            text: result.text?.slice(0, 500),
          },
          "editFrame: model returned no image",
        );
        throw new Error("Nano Banana returned no image");
      }

      imageLog.info(
        {
          bytes: file.uint8Array.length,
          mediaType: file.mediaType,
          ms: Date.now() - startedAt,
        },
        "editFrame: ok",
      );
      return { image: file.uint8Array, mediaType: file.mediaType };
    } catch (err) {
      imageLog.error(errInfo(err), "editFrame: model call failed");
      throw err;
    }
  },
};

export const imageEngine: ImageEngine = AI_STUB ? stubEngine : vertexEngine;
