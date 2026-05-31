/**
 * Thin typed client for the FrameMorph backend.
 *
 * Types are intentionally duplicated (not imported from backend) to keep the
 * frontend decoupled and independently buildable. They mirror domain/types.ts.
 */

interface VideoMeta {
  width: number;
  height: number;
  fps: number;
  frameCount: number;
  durationSec: number;
  codec: string;
}

interface Frame {
  index: number;
  path: string;
}

export interface InterlaceRamp {
  start: number;
  end: number;
}

export interface Operation {
  id: string;
  label: string;
  selection: { indices: number[] };
  prompt: string;
  interlace?: InterlaceRamp;
  createdAt: string;
}

export interface FrameEditResult {
  index: number;
  path: string;
  status: "ok" | "error";
  error?: string;
}

export interface OperationRun {
  operationId: string;
  status: "idle" | "running" | "complete" | "error" | "cancelled";
  results: FrameEditResult[];
}

export interface RenderOutput {
  id: string;
  path: string;
  composited: boolean;
  createdAt: string;
}

export interface ProjectManifest {
  id: string;
  name: string;
  videoPath: string;
  video: VideoMeta;
  frames: Frame[];
  operations: Operation[];
  runs: OperationRun[];
  outputs: RenderOutput[];
  createdAt: string;
  updatedAt: string;
}

export type CandidateStatus = "pending" | "running" | "done" | "error";

export interface GenerationCandidate {
  id: string;
  status: CandidateStatus;
  videoPath?: string;
  error?: string;
  promotedProjectId?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface GenerationGroup {
  id: string;
  name: string;
  prompt: string;
  candidates: GenerationCandidate[];
  createdAt: string;
  updatedAt: string;
}

const BASE = "/api/projects";
const GROUPS = "/api/groups";

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

export const api = {
  list: () => fetch(BASE).then(json<ProjectManifest[]>),

  get: (id: string) => fetch(`${BASE}/${id}`).then(json<ProjectManifest>),

  deleteProject: async (id: string) => {
    const res = await fetch(`${BASE}/${id}`, { method: "DELETE" });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  },

  uploadVideo: (name: string, file: File) => {
    const form = new FormData();
    form.set("name", name);
    form.set("video", file);
    return fetch(BASE, { method: "POST", body: form }).then(
      json<ProjectManifest>,
    );
  },

  generateVeo: (name: string, prompt: string) =>
    fetch(BASE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, prompt }),
    }).then(json<ProjectManifest>),

  addOperation: (projectId: string, op: Omit<Operation, "id" | "createdAt">) =>
    fetch(`${BASE}/${projectId}/operations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(op),
    }).then(json<Operation>),

  runOperation: (projectId: string, opId: string) =>
    fetch(`${BASE}/${projectId}/operations/${opId}/run`, {
      method: "POST",
    }).then(json<OperationRun>),

  render: (projectId: string, composite = true) =>
    fetch(`${BASE}/${projectId}/render`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ composite }),
    }).then(json<RenderOutput>),

  // --- Veo generation groups ---
  listGroups: () => fetch(GROUPS).then(json<GenerationGroup[]>),

  getGroup: (id: string) =>
    fetch(`${GROUPS}/${id}`).then(json<GenerationGroup>),

  createGroup: (name: string, prompt: string, count: number) =>
    fetch(GROUPS, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, prompt, count }),
    }).then(json<GenerationGroup>),

  promoteCandidate: (groupId: string, candidateId: string) =>
    fetch(`${GROUPS}/${groupId}/candidates/${candidateId}/promote`, {
      method: "POST",
    }).then(json<ProjectManifest>),

  candidateUrl: (groupId: string, name: string) =>
    `/media/groups/${groupId}/candidates/${name}`,

  // Media URL helpers.
  frameUrl: (projectId: string, index: number) =>
    `/media/${projectId}/frames/frame_${String(index).padStart(4, "0")}.png`,
  thumbUrl: (projectId: string, index: number) =>
    `/media/${projectId}/thumbs/thumb_${String(index).padStart(4, "0")}.png`,
  editUrl: (projectId: string, opId: string, index: number) =>
    `/media/${projectId}/edits/${opId}/frame_${String(index).padStart(4, "0")}.png`,
  /** Serve any manifest-relative media path (e.g. an edit result's `path`). */
  mediaUrl: (projectId: string, relPath: string) =>
    `/media/${projectId}/${relPath}`,
  sourceUrl: (projectId: string) => `/media/${projectId}/source`,
  outputUrl: (projectId: string, name: string) =>
    `/media/${projectId}/outputs/${name}`,

  // WebSocket progress. The Worker's ProjectHub DO broadcasts {channel, event}.
  // Op progress is keyed by the project DO (pass ?project=).
  opWsUrl: (projectId: string, opId: string) =>
    `${wsBase()}/api/ws/op/${opId}?project=${projectId}`,
  groupWsUrl: (groupId: string) => `${wsBase()}/api/ws/group/${groupId}`,
};

/** ws:// origin matching the current page (Vite proxies /api to the Worker). */
function wsBase(): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}`;
}
