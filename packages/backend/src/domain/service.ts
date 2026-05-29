/**
 * Project service — the orchestration layer the HTTP routes call into.
 *
 * Ties together store + media engine + AI engine + operation runner. Holds
 * in-memory job state for SSE progress streaming.
 */

import { randomUUID } from "node:crypto";
import { extname, join } from "node:path";
import { imageEngine } from "../ai/image.ts";
import { videoEngine } from "../ai/video.ts";
import { errInfo, log } from "../log.ts";
import * as media from "../media/ffmpeg.ts";
import { runOperation } from "./operations.ts";
import * as store from "./store.ts";
import type {
  FrameSelection,
  GenerationCandidate,
  GenerationGroup,
  InterlaceRamp,
  Operation,
  OperationRun,
  ProjectManifest,
  RenderOutput,
} from "./types.ts";

const now = () => new Date().toISOString();

/** ---- Progress pub/sub for SSE ---- */
type ProgressEvent = {
  type: "progress" | "done" | "error";
  done?: number;
  total?: number;
  lastIndex?: number;
  message?: string;
};
const subscribers = new Map<string, Set<(e: ProgressEvent) => void>>();

export function subscribe(jobId: string, fn: (e: ProgressEvent) => void) {
  let set = subscribers.get(jobId);
  if (!set) {
    set = new Set();
    subscribers.set(jobId, set);
  }
  set.add(fn);
  return () => {
    set.delete(fn);
  };
}

function emit(jobId: string, e: ProgressEvent) {
  const set = subscribers.get(jobId);
  if (!set) return;
  for (const fn of set) fn(e);
}

/** ---- Generation-group pub/sub for SSE (separate channel) ---- */
export type GroupEvent =
  | { type: "candidate"; candidate: GenerationCandidate }
  | { type: "done" }
  | { type: "error"; message: string };

const groupSubscribers = new Map<string, Set<(e: GroupEvent) => void>>();

export function subscribeGroup(groupId: string, fn: (e: GroupEvent) => void) {
  let set = groupSubscribers.get(groupId);
  if (!set) {
    set = new Set();
    groupSubscribers.set(groupId, set);
  }
  set.add(fn);
  return () => {
    set.delete(fn);
  };
}

function emitGroup(groupId: string, e: GroupEvent) {
  const set = groupSubscribers.get(groupId);
  if (!set) return;
  for (const fn of set) fn(e);
}

/** ---- Project creation ---- */

async function ingestVideo(
  manifest: ProjectManifest,
): Promise<ProjectManifest> {
  const id = manifest.id;
  await store.ensureProjectDirs(id);
  const videoAbs = store.projectPath(id, manifest.videoPath);

  manifest.video = await media.probe(videoAbs);

  const framesDir = store.projectPath(id, "frames");
  const count = await media.splitFrames(videoAbs, framesDir);
  await media.makeThumbnails(framesDir, store.projectPath(id, "thumbs"));

  manifest.frames = Array.from({ length: count }, (_, i) => ({
    index: i + 1,
    path: join("frames", store.frameName(i + 1)),
  }));

  await store.saveManifest(manifest);
  return manifest;
}

export async function createFromUpload(
  name: string,
  originalName: string,
  bytes: ArrayBuffer,
): Promise<ProjectManifest> {
  const id = randomUUID();
  await store.ensureProjectDirs(id);
  const ext = extname(originalName) || ".mp4";
  const videoRel = `source${ext}`;
  await Bun.write(store.projectPath(id, videoRel), bytes);

  const manifest: ProjectManifest = {
    id,
    name,
    source: { kind: "upload", originalName },
    videoPath: videoRel,
    video: {
      width: 0,
      height: 0,
      fps: 0,
      frameCount: 0,
      durationSec: 0,
      codec: "",
    },
    frames: [],
    operations: [],
    runs: [],
    outputs: [],
    createdAt: now(),
    updatedAt: now(),
  };
  await store.saveManifest(manifest);
  return ingestVideo(manifest);
}

/** Build + ingest a project from already-generated Veo video bytes. */
async function createVeoProject(
  name: string,
  prompt: string,
  video: Uint8Array,
): Promise<ProjectManifest> {
  const id = randomUUID();
  await store.ensureProjectDirs(id);
  const videoRel = "source.mp4";
  await Bun.write(store.projectPath(id, videoRel), video);

  const manifest: ProjectManifest = {
    id,
    name,
    source: { kind: "veo", prompt },
    videoPath: videoRel,
    video: {
      width: 0,
      height: 0,
      fps: 0,
      frameCount: 0,
      durationSec: 0,
      codec: "",
    },
    frames: [],
    operations: [],
    runs: [],
    outputs: [],
    createdAt: now(),
    updatedAt: now(),
  };
  await store.saveManifest(manifest);
  return ingestVideo(manifest);
}

export async function createFromVeo(
  name: string,
  prompt: string,
): Promise<ProjectManifest> {
  const result = await videoEngine.generateVideo({ prompt });
  return createVeoProject(name, prompt, result.video);
}

/** ---- Veo generation groups ---- */

/** Hard cap on concurrent Veo tries per group. */
const MAX_GROUP_TRIES = 10;

/**
 * Create a generation group and fire N concurrent Veo tries in the background.
 * Returns immediately with the group in its initial "pending" state; callers
 * stream live updates via `subscribeGroup` (SSE) or re-fetch the group.
 */
export async function createGroup(
  name: string,
  prompt: string,
  count: number,
): Promise<GenerationGroup> {
  const n = Math.max(1, Math.min(MAX_GROUP_TRIES, Math.floor(count)));
  const id = randomUUID();
  await store.ensureGroupDirs(id);

  const group: GenerationGroup = {
    id,
    name,
    prompt,
    candidates: Array.from({ length: n }, () => ({
      id: randomUUID(),
      status: "pending" as const,
    })),
    createdAt: now(),
    updatedAt: now(),
  };
  await store.saveGroup(group);

  // Fire-and-forget: run all tries concurrently, persist + emit as they land.
  runGroupJob(group).catch((err) => {
    emitGroup(group.id, {
      type: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  });

  return group;
}

/**
 * Run every candidate of a group concurrently.
 *
 * Candidates share ONE in-memory group object as the source of truth and a
 * serialized write queue, so parallel status updates never clobber each other
 * (a read-modify-write race when each task reloaded the file independently).
 */
async function runGroupJob(group: GenerationGroup): Promise<void> {
  const groupLog = log.child({ sys: "group", groupId: group.id });
  groupLog.info(
    { tries: group.candidates.length, prompt: group.prompt },
    "group: starting tries",
  );

  // Serialize all persistence behind a single chained promise.
  let writeChain: Promise<unknown> = Promise.resolve();
  const persist = (candidate: GenerationCandidate) => {
    emitGroup(group.id, { type: "candidate", candidate });
    writeChain = writeChain.then(() => store.saveGroup(group));
    return writeChain;
  };

  await Promise.all(
    group.candidates.map((candidate) =>
      runCandidate(group, candidate, persist, groupLog),
    ),
  );
  await writeChain;

  const ok = group.candidates.filter((c) => c.status === "done").length;
  const failed = group.candidates.filter((c) => c.status === "error").length;
  groupLog.info({ ok, failed }, "group: all tries settled");
  emitGroup(group.id, { type: "done" });
}

/** Generate a single candidate clip, mutating the shared group in place. */
async function runCandidate(
  group: GenerationGroup,
  candidate: GenerationCandidate,
  persist: (c: GenerationCandidate) => Promise<unknown>,
  groupLog: typeof log,
): Promise<void> {
  candidate.status = "running";
  candidate.startedAt = now();
  await persist(candidate);

  try {
    const result = await videoEngine.generateVideo({ prompt: group.prompt });
    const rel = join("candidates", `${candidate.id}.mp4`);
    await Bun.write(store.groupPath(group.id, rel), result.video);
    candidate.status = "done";
    candidate.videoPath = rel;
    candidate.finishedAt = now();
    await persist(candidate);
    groupLog.info({ candidateId: candidate.id }, "candidate: done");
  } catch (err) {
    candidate.status = "error";
    candidate.error = err instanceof Error ? err.message : String(err);
    candidate.finishedAt = now();
    await persist(candidate);
    groupLog.error(
      { candidateId: candidate.id, ...errInfo(err) },
      "candidate: failed",
    );
  }
}

/**
 * Promote a finished candidate into a full, frame-split editable project.
 * The candidate clip is copied in and ingested exactly like an upload/Veo.
 */
export async function promoteCandidate(
  groupId: string,
  candidateId: string,
): Promise<ProjectManifest> {
  const group = await store.loadGroup(groupId);
  if (!group) throw new Error(`Group ${groupId} not found`);
  const candidate = group.candidates.find((c) => c.id === candidateId);
  if (!candidate) throw new Error(`Candidate ${candidateId} not found`);
  if (candidate.status !== "done" || !candidate.videoPath) {
    throw new Error("Candidate is not ready to promote");
  }

  const bytes = await Bun.file(
    store.groupPath(groupId, candidate.videoPath),
  ).bytes();
  const project = await createVeoProject(
    `${group.name} · ${candidateId.slice(0, 4)}`,
    group.prompt,
    bytes,
  );

  candidate.promotedProjectId = project.id;
  await store.saveGroup(group);
  return project;
}

export const listGroups = store.listGroups;
export const getGroup = store.loadGroup;

/** ---- Operations ---- */

export async function addOperation(
  projectId: string,
  input: {
    label: string;
    selection: FrameSelection;
    prompt: string;
    interlace?: InterlaceRamp;
  },
): Promise<Operation> {
  const manifest = await mustLoad(projectId);
  const op: Operation = {
    id: randomUUID(),
    label: input.label,
    selection: {
      indices: [...new Set(input.selection.indices)].sort((a, b) => a - b),
    },
    prompt: input.prompt,
    interlace: input.interlace,
    createdAt: now(),
  };
  manifest.operations.push(op);
  await store.saveManifest(manifest);
  return op;
}

/**
 * Begin an operation job in the BACKGROUND and return its initial run record
 * immediately (so the HTTP request never blocks for the full, possibly
 * minutes-long, morph). Progress is streamed over SSE under jobId = operationId.
 *
 * NOTE: this is the kind of durable background work Cloudflare Workflows /
 * Durable Objects handle natively; here we approximate it with a fire-and-forget
 * promise on a single long-lived Bun process.
 */
export async function startOperationJob(
  projectId: string,
  operationId: string,
): Promise<OperationRun> {
  const manifest = await mustLoad(projectId);
  const op = manifest.operations.find((o) => o.id === operationId);
  if (!op) throw new Error(`Operation ${operationId} not found`);

  // Persist a "running" record up front so the client gets immediate confirmation
  // and a re-fetch reflects the in-flight state.
  const run: OperationRun = {
    operationId: op.id,
    status: "running",
    results: [],
    startedAt: now(),
  };
  upsertRun(manifest, run);
  await store.saveManifest(manifest);

  // Run the actual job detached; it persists + emits its own terminal state.
  runOperationJob(projectId, operationId).catch((err) => {
    log.error(
      { sys: "op", opId: operationId, ...errInfo(err) },
      "background operation job failed",
    );
  });

  return run;
}

/** Run an operation; streams progress under jobId = operationId. */
export async function runOperationJob(
  projectId: string,
  operationId: string,
): Promise<OperationRun> {
  const manifest = await mustLoad(projectId);
  const op = manifest.operations.find((o) => o.id === operationId);
  if (!op) throw new Error(`Operation ${operationId} not found`);

  const editsDir = store.projectPath(projectId, join("edits", op.id));
  await Bun.$`mkdir -p ${editsDir}`;

  const run: OperationRun = {
    operationId: op.id,
    status: "running",
    results: [],
    startedAt: now(),
  };
  upsertRun(manifest, run);
  await store.saveManifest(manifest);

  try {
    const results = await runOperation(op, {
      engine: imageEngine,
      loadFrame: async (index) => {
        const file = Bun.file(
          store.projectPath(projectId, join("frames", store.frameName(index))),
        );
        return new Uint8Array(await file.arrayBuffer());
      },
      saveEdit: async (index, bytes) => {
        const rel = join("edits", op.id, store.frameName(index));
        await Bun.write(store.projectPath(projectId, rel), bytes);
        return rel;
      },
      onProgress: (done, total, lastIndex) =>
        emit(op.id, { type: "progress", done, total, lastIndex }),
      // Force every edit back to the source video's exact resolution.
      width: manifest.video.width,
      height: manifest.video.height,
    });

    run.results = results;
    const failed = results.filter((r) => r.status === "error");
    run.status = failed.length > 0 ? "error" : "complete";
    run.finishedAt = now();
    upsertRun(manifest, run);
    await store.saveManifest(manifest);
    emit(op.id, { type: "done" });
    if (failed.length > 0) {
      log.warn(
        {
          sys: "op",
          opId: op.id,
          failed: failed.length,
          total: results.length,
          // Surface the distinct error messages so the cause is in the log.
          errors: [...new Set(failed.map((f) => f.error))],
        },
        "operation completed with frame errors",
      );
    } else {
      log.info(
        { sys: "op", opId: op.id, frames: results.length },
        "operation complete",
      );
    }
    return run;
  } catch (err) {
    run.status = "error";
    run.error = err instanceof Error ? err.message : String(err);
    run.finishedAt = now();
    upsertRun(manifest, run);
    await store.saveManifest(manifest);
    emit(op.id, { type: "error", message: run.error });
    log.error(
      { sys: "op", opId: op.id, ...errInfo(err) },
      "operation job threw",
    );
    throw err;
  }
}

/** ---- Render / stitch ---- */

/** Latest successful edit per frame index across all runs (last run wins). */
function collectLatestEdits(manifest: ProjectManifest): Map<number, string> {
  const latest = new Map<number, string>();
  for (const run of manifest.runs) {
    const usable = run.status === "complete" || run.status === "error";
    if (!usable) continue;
    for (const r of run.results) {
      if (r.status === "ok") latest.set(r.index, r.path);
    }
  }
  return latest;
}

/** Copy originals (overlaid with edits when compositing) into a flat stage dir. */
async function stageFrames(
  projectId: string,
  manifest: ProjectManifest,
  stageDir: string,
  composite: boolean,
): Promise<void> {
  await Bun.$`mkdir -p ${stageDir}`;
  const edits = composite ? collectLatestEdits(manifest) : new Map();
  for (const frame of manifest.frames) {
    const src = edits.get(frame.index) ?? frame.path;
    const dest = join(stageDir, store.frameName(frame.index));
    await Bun.$`cp ${store.projectPath(projectId, src)} ${dest}`;
  }
}

export async function render(
  projectId: string,
  opts: { composite: boolean } = { composite: true },
): Promise<RenderOutput> {
  const manifest = await mustLoad(projectId);

  const renderId = randomUUID().slice(0, 8);
  const stageDir = store.projectPath(
    projectId,
    join("outputs", `stage_${renderId}`),
  );
  await stageFrames(projectId, manifest, stageDir, opts.composite);

  const outRel = join("outputs", `render_${renderId}.mp4`);
  await media.stitchFrames({
    framesDir: stageDir,
    pattern: "frame_%04d.png",
    fps: manifest.video.fps || 24,
    outPath: store.projectPath(projectId, outRel),
    audioFrom: store.projectPath(projectId, manifest.videoPath),
  });

  await Bun.$`rm -rf ${stageDir}`;

  const output: RenderOutput = {
    id: renderId,
    path: outRel,
    composited: opts.composite,
    createdAt: now(),
  };
  manifest.outputs.unshift(output);
  await store.saveManifest(manifest);
  return output;
}

/** ---- helpers ---- */

async function mustLoad(id: string): Promise<ProjectManifest> {
  const m = await store.loadManifest(id);
  if (!m) throw new Error(`Project ${id} not found`);
  return m;
}

function upsertRun(manifest: ProjectManifest, run: OperationRun) {
  const i = manifest.runs.findIndex((r) => r.operationId === run.operationId);
  if (i >= 0) manifest.runs[i] = run;
  else manifest.runs.push(run);
}

export const list = store.listProjects;
export const get = store.loadManifest;

/** Permanently delete a project and all its media. Idempotent. */
export async function deleteProject(projectId: string): Promise<void> {
  log.info({ sys: "project", projectId }, "deleting project");
  await store.deleteProject(projectId);
}
