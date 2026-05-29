/**
 * FrameMorph domain model.
 *
 * A Project is a folder on disk: the source video, its extracted frames, a set
 * of user-defined Operations over frame selections, and any rendered outputs.
 * The Manifest (manifest.json) is the single source of truth and is designed to
 * be diff-friendly and replayable.
 */

/** ISO-8601 timestamp string. */
export type Timestamp = string;

export interface VideoMeta {
  width: number;
  height: number;
  /** Frames per second as a number (e.g. 24, 29.97). */
  fps: number;
  frameCount: number;
  durationSec: number;
  codec: string;
}

/** A single extracted frame. `index` is 1-based to match ffmpeg's %04d output. */
export interface Frame {
  index: number;
  /** Relative path within the project dir, e.g. "frames/frame_0001.png". */
  path: string;
}

/** A contiguous or sparse selection of frames by index. */
export interface FrameSelection {
  /** Explicit, sorted, de-duplicated 1-based frame indices. */
  indices: number[];
}

/**
 * Boundary "interlace" — ramp the edit's intensity in/out at the edges of the
 * selection so a morph fades into and out of the surrounding footage instead of
 * popping on/off. Each count is how many frames the ramp spans. 0 disables.
 */
export interface InterlaceRamp {
  /** Frames over which the edit ramps 0 -> 1 at the START of the selection. */
  start: number;
  /** Frames over which the edit ramps 1 -> 0 at the END of the selection. */
  end: number;
}

export interface Operation {
  id: string;
  label: string;
  selection: FrameSelection;
  /** The Nano Banana 2 edit instruction (applied independently per frame). */
  prompt: string;
  /** Boundary intensity ramp; omitted/zero means a hard, full-strength edit. */
  interlace?: InterlaceRamp;
  createdAt: Timestamp;
}

export type OperationRunStatus =
  | "idle"
  | "running"
  | "complete"
  | "error"
  | "cancelled";

/** Per-frame result of running an Operation. */
export interface FrameEditResult {
  index: number;
  /** Relative path to the edited frame, e.g. "edits/<opId>/frame_0001.png". */
  path: string;
  status: "ok" | "error";
  error?: string;
}

export interface OperationRun {
  operationId: string;
  status: OperationRunStatus;
  results: FrameEditResult[];
  startedAt?: Timestamp;
  finishedAt?: Timestamp;
  error?: string;
}

export type ProjectSource =
  | { kind: "upload"; originalName: string }
  | { kind: "veo"; prompt: string; operationName?: string };

export interface RenderOutput {
  id: string;
  /** Relative path to the stitched video, e.g. "outputs/render_001.mp4". */
  path: string;
  /** Whether edited frames were composited over the originals. */
  composited: boolean;
  createdAt: Timestamp;
}

export interface ProjectManifest {
  id: string;
  name: string;
  source: ProjectSource;
  /** Relative path to the source video within the project dir. */
  videoPath: string;
  video: VideoMeta;
  frames: Frame[];
  operations: Operation[];
  runs: OperationRun[];
  outputs: RenderOutput[];
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/* ----------------------------------------------------------------------------
 * Veo generation groups.
 *
 * One prompt fans out into up to 10 concurrent Veo "tries" (candidates) that
 * generate in parallel. Candidates are NOT projects — they're cheap clips you
 * compare in the sidebar, then PROMOTE the best one into a full, frame-split,
 * editable project. This keeps us from splitting N videos we'll throw away.
 * ------------------------------------------------------------------------- */

export type CandidateStatus = "pending" | "running" | "done" | "error";

export interface GenerationCandidate {
  id: string;
  status: CandidateStatus;
  /** Relative path to the candidate clip once done, e.g. "candidates/<id>.mp4". */
  videoPath?: string;
  error?: string;
  /** Set once this candidate has been promoted into a project. */
  promotedProjectId?: string;
  startedAt?: Timestamp;
  finishedAt?: Timestamp;
}

export interface GenerationGroup {
  id: string;
  name: string;
  prompt: string;
  candidates: GenerationCandidate[];
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
