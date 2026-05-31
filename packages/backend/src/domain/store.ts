/**
 * Project store — R2-backed object storage (replaces the local filesystem).
 *
 * Keys mirror the old on-disk layout as path-like strings:
 *   projects/<id>/manifest.json
 *   projects/<id>/source.<ext>
 *   projects/<id>/frames/frame_0001.png
 *   projects/<id>/thumbs/thumb_0001.png
 *   projects/<id>/edits/<opId>/frame_0001.png
 *   projects/<id>/outputs/render_001.mp4
 *   groups/<id>/group.json
 *   groups/<id>/candidates/<cid>.mp4
 *
 * R2 has no directories, so the old `ensure*Dirs` calls become no-ops. Function
 * signatures are preserved so callers are unchanged.
 */

import type { GenerationGroup, ProjectManifest } from "./types.ts";

let bucket: R2Bucket | null = null;

/** Bind the R2 bucket from the Worker env (idempotent). */
export function initStore(media: R2Bucket): void {
  bucket = media;
}

function r2(): R2Bucket {
  if (!bucket) throw new Error("store accessed before initStore()");
  return bucket;
}

const PROJECTS = "projects";
const GROUPS = "groups";

/** Key for a path within a project (e.g. "frames/frame_0001.png"). */
export function projectPath(id: string, rel: string): string {
  return `${PROJECTS}/${id}/${rel}`;
}

/** Key for a path within a group. */
export function groupPath(id: string, rel: string): string {
  return `${GROUPS}/${id}/${rel}`;
}

const manifestPath = (id: string) => projectPath(id, "manifest.json");
const groupJsonPath = (id: string) => groupPath(id, "group.json");

/* ---- Raw byte helpers (used by service + media serving) ---- */

export async function putBytes(
  key: string,
  body: ArrayBuffer | Uint8Array | ReadableStream,
  contentType?: string,
): Promise<void> {
  await r2().put(key, body, {
    httpMetadata: contentType ? { contentType } : undefined,
  });
}

export async function getBytes(key: string): Promise<ArrayBuffer | null> {
  const obj = await r2().get(key);
  return obj ? await obj.arrayBuffer() : null;
}

/** Get an R2 object (for streaming / range serving in media routes). */
export function getObject(
  key: string,
  options?: R2GetOptions,
): Promise<R2ObjectBody | null> {
  return r2().get(key, options);
}

/* ---- Directory ensures: no-ops under R2 (kept for call-site parity) ---- */
export async function ensureProjectDirs(_id: string): Promise<void> {}
export async function ensureGroupDirs(_id: string): Promise<void> {}

/* ---- Manifests ---- */

export async function saveManifest(m: ProjectManifest): Promise<void> {
  m.updatedAt = new Date().toISOString();
  await r2().put(manifestPath(m.id), JSON.stringify(m, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });
}

export async function loadManifest(
  id: string,
): Promise<ProjectManifest | null> {
  const obj = await r2().get(manifestPath(id));
  return obj ? ((await obj.json()) as ProjectManifest) : null;
}

/** Permanently remove all objects under a project. */
export async function deleteProject(id: string): Promise<void> {
  await deletePrefix(`${PROJECTS}/${id}/`);
}

export async function listProjects(): Promise<ProjectManifest[]> {
  return listJson<ProjectManifest>(`${PROJECTS}/`, "/manifest.json");
}

/* ---- Groups ---- */

export async function saveGroup(g: GenerationGroup): Promise<void> {
  g.updatedAt = new Date().toISOString();
  await r2().put(groupJsonPath(g.id), JSON.stringify(g, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });
}

export async function loadGroup(id: string): Promise<GenerationGroup | null> {
  const obj = await r2().get(groupJsonPath(id));
  return obj ? ((await obj.json()) as GenerationGroup) : null;
}

export async function listGroups(): Promise<GenerationGroup[]> {
  return listJson<GenerationGroup>(`${GROUPS}/`, "/group.json");
}

/* ---- Helpers ---- */

/** 1-based index -> zero-padded frame filename (matches ffmpeg %04d). */
export function frameName(index: number): string {
  return `frame_${String(index).padStart(4, "0")}.png`;
}

/** Load + parse every JSON object under `prefix` whose key ends with `suffix`. */
async function listJson<T extends { createdAt: string }>(
  prefix: string,
  suffix: string,
): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await r2().list({ prefix, cursor, limit: 1000 });
    for (const o of page.objects) {
      if (!o.key.endsWith(suffix)) continue;
      const obj = await r2().get(o.key);
      if (obj) out.push((await obj.json()) as T);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Delete every object under a key prefix (R2 has no recursive delete). */
async function deletePrefix(prefix: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await r2().list({ prefix, cursor, limit: 1000 });
    if (page.objects.length > 0) {
      await r2().delete(page.objects.map((o) => o.key));
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}
