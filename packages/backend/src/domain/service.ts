/**
 * Project service — the orchestration layer the routes call into.
 *
 * Ties together the R2 store + ffmpeg Container + AI engines + operation runner.
 * Progress is published via the injectable `publish`/`publishGroup` sinks (wired
 * to the ProjectHub Durable Object by the entry), so it works across isolates.
 */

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
const uuid = () => crypto.randomUUID();

/** Extension from an upload filename (defaults to .mp4). */
function extname(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i) : ".mp4";
}

/* ---- Progress sinks (wired to the ProjectHub DO by the entry) ---- */

export type ProgressEvent = {
  type: "progress" | "done" | "error";
  done?: number;
  total?: number;
  lastIndex?: number;
  message?: string;
};
export type GroupEvent =
  | { type: "candidate"; candidate: GenerationCandidate }
  | { type: "done" }
  | { type: "error"; message: string };

type Publisher = (channel: string, event: unknown) => void;
let publisher: Publisher = () => {};

/** Set the sink that forwards events to subscribers (the DO). */
export function setPublisher(fn: Publisher): void {
  publisher = fn;
}

const emit = (opId: string, e: ProgressEvent) => publisher(`op:${opId}`, e);
const emitGroup = (groupId: string, e: GroupEvent) =>
  publisher(`group:${groupId}`, e);

/* ---- Project creation ---- */

async function ingestVideo(
  manifest: ProjectManifest,
): Promise<ProjectManifest> {
  const id = manifest.id;
  const srcKey = store.projectPath(id, manifest.videoPath);
  const framePrefix = store.projectPath(id, "frames/");
  const thumbPrefix = store.projectPath(id, "thumbs/");

  // The Container reads/writes R2 directly (via the Worker callback); only
  // metadata + keys cross the wire here.
  manifest.video = await media.probe(srcKey);
  const count = await media.splitFrames(srcKey, framePrefix);
  await media.makeThumbnails(framePrefix, thumbPrefix, count);

  manifest.frames = Array.from({ length: count }, (_, i) => ({
    index: i + 1,
    path: `frames/${store.frameName(i + 1)}`,
  }));

  await store.saveManifest(manifest);
  return manifest;
}

const pad = (n: number) => String(n).padStart(4, "0");

export async function createFromUpload(
  name: string,
  originalName: string,
  bytes: ArrayBuffer,
): Promise<ProjectManifest> {
  const id = uuid();
  const ext = extname(originalName);
  const videoRel = `source${ext}`;
  await store.putBytes(store.projectPath(id, videoRel), bytes, "video/mp4");

  const manifest = blankManifest(id, name, {
    kind: "upload",
    originalName,
  });
  manifest.videoPath = videoRel;
  // Only persist once ingest (probe/split/thumbs) succeeds, so a mid-ingest
  // failure never leaves a zombie `frames: 0` project in the list.
  return ingestVideo(manifest);
}

/** Build + ingest a project from already-generated Veo video bytes. */
async function createVeoProject(
  name: string,
  prompt: string,
  video: Uint8Array,
): Promise<ProjectManifest> {
  const id = uuid();
  const videoRel = "source.mp4";
  await store.putBytes(store.projectPath(id, videoRel), video, "video/mp4");

  const manifest = blankManifest(id, name, { kind: "veo", prompt });
  manifest.videoPath = videoRel;
  // Persist only after successful ingest (no zombie projects on failure).
  return ingestVideo(manifest);
}

function blankManifest(
  id: string,
  name: string,
  source: ProjectManifest["source"],
): ProjectManifest {
  return {
    id,
    name,
    source,
    videoPath: "",
    video: { width: 0, height: 0, fps: 0, frameCount: 0, durationSec: 0, codec: "" },
    frames: [],
    operations: [],
    runs: [],
    outputs: [],
    createdAt: now(),
    updatedAt: now(),
  };
}

export async function createFromVeo(
  name: string,
  prompt: string,
): Promise<ProjectManifest> {
  const result = await videoEngine.generateVideo({ prompt });
  return createVeoProject(name, prompt, result.video);
}

/* ---- Veo generation groups ---- */

const MAX_GROUP_TRIES = 10;

export async function createGroup(
  name: string,
  prompt: string,
  count: number,
): Promise<GenerationGroup> {
  const n = Math.max(1, Math.min(MAX_GROUP_TRIES, Math.floor(count)));
  const id = uuid();

  const group: GenerationGroup = {
    id,
    name,
    prompt,
    candidates: Array.from({ length: n }, () => ({
      id: uuid(),
      status: "pending" as const,
    })),
    createdAt: now(),
    updatedAt: now(),
  };
  await store.saveGroup(group);
  return group;
}

/**
 * Run every candidate of a group concurrently. Returns when all settle.
 * The caller (entry) runs this in a `waitUntil`/DO context so it survives the
 * HTTP response.
 */
export async function runGroupJob(groupId: string): Promise<void> {
  const group = await store.loadGroup(groupId);
  if (!group) throw new Error(`Group ${groupId} not found`);

  const groupLog = log.child({ sys: "group", groupId: group.id });
  groupLog.info(
    { tries: group.candidates.length, prompt: group.prompt },
    "group: starting tries",
  );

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
    const rel = `candidates/${candidate.id}.mp4`;
    await store.putBytes(store.groupPath(group.id, rel), result.video, "video/mp4");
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

  const bytes = await store.getBytes(
    store.groupPath(groupId, candidate.videoPath),
  );
  if (!bytes) throw new Error("Candidate clip missing");
  const project = await createVeoProject(
    `${group.name} · ${candidateId.slice(0, 4)}`,
    group.prompt,
    new Uint8Array(bytes),
  );

  candidate.promotedProjectId = project.id;
  await store.saveGroup(group);
  return project;
}

export const listGroups = store.listGroups;
export const getGroup = store.loadGroup;

/* ---- Operations ---- */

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
    id: uuid(),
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
 * Run an operation end-to-end: fan out per-frame edits, persist + emit progress.
 * The entry runs this detached (waitUntil/DO) so the HTTP request can return
 * immediately with the initial "running" run from `startOperationJob`.
 */
export async function runOperationJob(
  projectId: string,
  operationId: string,
): Promise<OperationRun> {
  const manifest = await mustLoad(projectId);
  const op = manifest.operations.find((o) => o.id === operationId);
  if (!op) throw new Error(`Operation ${operationId} not found`);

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
        const bytes = await store.getBytes(
          store.projectPath(projectId, `frames/${store.frameName(index)}`),
        );
        if (!bytes) throw new Error(`frame ${index} missing`);
        return new Uint8Array(bytes);
      },
      saveEdit: async (index, bytes) => {
        const rel = `edits/${op.id}/${store.frameName(index)}`;
        await store.putBytes(
          store.projectPath(projectId, rel),
          bytes,
          "image/png",
        );
        return rel;
      },
      onProgress: (done, total, lastIndex) =>
        emit(op.id, { type: "progress", done, total, lastIndex }),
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
    log.error({ sys: "op", opId: op.id, ...errInfo(err) }, "operation job threw");
    throw err;
  }
}

/** Persist a "running" run up front; the entry runs the job detached. */
export async function startOperationJob(
  projectId: string,
  operationId: string,
): Promise<OperationRun> {
  const manifest = await mustLoad(projectId);
  const op = manifest.operations.find((o) => o.id === operationId);
  if (!op) throw new Error(`Operation ${operationId} not found`);
  const run: OperationRun = {
    operationId: op.id,
    status: "running",
    results: [],
    startedAt: now(),
  };
  upsertRun(manifest, run);
  await store.saveManifest(manifest);
  return run;
}

/* ---- Render / stitch ---- */

/** Latest successful edit per frame index across all runs (last run wins). */
function collectLatestEdits(manifest: ProjectManifest): Map<number, string> {
  const latest = new Map<number, string>();
  for (const run of manifest.runs) {
    if (run.status !== "complete" && run.status !== "error") continue;
    for (const r of run.results) {
      if (r.status === "ok") latest.set(r.index, r.path);
    }
  }
  return latest;
}

export async function render(
  projectId: string,
  opts: { composite: boolean } = { composite: true },
): Promise<RenderOutput> {
  const manifest = await mustLoad(projectId);

  // Assemble the ordered frame KEYS (originals, overlaid with latest edits).
  // The Container reads them from R2 directly and writes the mp4 back to R2.
  const edits = opts.composite ? collectLatestEdits(manifest) : new Map();
  const frameKeys = manifest.frames.map((frame) =>
    store.projectPath(projectId, edits.get(frame.index) ?? frame.path),
  );

  const renderId = uuid().slice(0, 8);
  const outRel = `outputs/render_${renderId}.mp4`;
  await media.stitchFrames({
    frameKeys,
    outKey: store.projectPath(projectId, outRel),
    fps: manifest.video.fps || 24,
    audioKey: store.projectPath(projectId, manifest.videoPath),
  });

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

/* ---- helpers ---- */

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

export async function deleteProject(projectId: string): Promise<void> {
  log.info({ sys: "project", projectId }, "deleting project");
  await store.deleteProject(projectId);
}
