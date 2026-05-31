/**
 * Image engine — Nano Banana 2 (Gemini image) frame editing.
 *
 * Each frame is edited independently: one source image + the text instruction,
 * returning the edited image in `result.files`. We pin the response to an image
 * modality and the source aspect ratio so the model edits in place rather than
 * reframing or replying conversationally.
 */

import { errInfo, log } from "../log.ts";
import { AI_STUB, NANO_BANANA_MODEL, vertexPost } from "./provider.ts";

const imageLog = log.child({ sys: "image" });

const toB64 = (b: Uint8Array) => {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) {
    s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  }
  return btoa(s);
};
const fromB64 = (s: string) =>
  Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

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

const vertexEngine: ImageEngine = {
  async editFrame({ image, prompt, mediaType = "image/png", width, height }) {
    // Stub passthrough for offline runs (checked per-call since env is bound
    // per-request on Workers, not at module load).
    if (AI_STUB()) return { image, mediaType };
    imageLog.debug(
      { promptChars: prompt.length, mediaType },
      "editFrame: requesting",
    );
    const startedAt = Date.now();
    try {
      const aspectRatio = nearestAspectRatio(width, height);
      const json = (await vertexPost(NANO_BANANA_MODEL(), "generateContent", {
        contents: [
          {
            role: "user",
            parts: [
              {
                text: `Apply this edit to the image: ${prompt}${sizeInstruction(width, height)}`,
              },
              { inlineData: { mimeType: mediaType, data: toB64(image) } },
            ],
          },
        ],
        generationConfig: {
          responseModalities: ["IMAGE"],
          ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}),
        },
      })) as {
        candidates?: Array<{
          content?: { parts?: Array<{ inlineData?: { mimeType: string; data: string } }> };
          finishReason?: string;
        }>;
      };

      const part = json.candidates?.[0]?.content?.parts?.find(
        (p) => p.inlineData?.mimeType.startsWith("image/"),
      );
      if (!part?.inlineData) {
        imageLog.error(
          { finishReason: json.candidates?.[0]?.finishReason },
          "editFrame: model returned no image",
        );
        throw new Error("Nano Banana returned no image");
      }

      const out = fromB64(part.inlineData.data);
      imageLog.info(
        { bytes: out.length, mediaType: part.inlineData.mimeType, ms: Date.now() - startedAt },
        "editFrame: ok",
      );
      return { image: out, mediaType: part.inlineData.mimeType };
    } catch (err) {
      imageLog.error(errInfo(err), "editFrame: model call failed");
      throw err;
    }
  },
};

export const imageEngine: ImageEngine = vertexEngine;
