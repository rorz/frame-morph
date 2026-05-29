/**
 * Project store — filesystem layout + manifest persistence.
 *
 * On-disk layout per project (under DATA_DIR/projects/<id>/):
 *   manifest.json          single source of truth
 *   source.<ext>           the source video
 *   frames/frame_0001.png  extracted originals
 *   thumbs/thumb_0001.png  downscaled filmstrip thumbnails
 *   edits/<opId>/frame_0001.png  edited frames per operation
 *   outputs/render_001.mp4 stitched renders
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { env } from "../env.ts";
import type { GenerationGroup, ProjectManifest } from "./types.ts";

const DATA_DIR = env.DATA_DIR;
const PROJECTS_DIR = join(DATA_DIR, "projects");
const GROUPS_DIR = join(DATA_DIR, "groups");

function projectDir(id: string): string {
  return join(PROJECTS_DIR, id);
}

export function projectPath(id: string, rel: string): string {
  return join(projectDir(id), rel);
}

function manifestPath(id: string): string {
  return projectPath(id, "manifest.json");
}

export async function ensureProjectDirs(id: string): Promise<void> {
  const base = projectDir(id);
  await Promise.all([
    mkdir(join(base, "frames"), { recursive: true }),
    mkdir(join(base, "thumbs"), { recursive: true }),
    mkdir(join(base, "edits"), { recursive: true }),
    mkdir(join(base, "outputs"), { recursive: true }),
  ]);
}

export async function saveManifest(m: ProjectManifest): Promise<void> {
  m.updatedAt = new Date().toISOString();
  await mkdir(projectDir(m.id), { recursive: true });
  await Bun.write(manifestPath(m.id), JSON.stringify(m, null, 2));
}

export async function loadManifest(
  id: string,
): Promise<ProjectManifest | null> {
  const file = Bun.file(manifestPath(id));
  if (!(await file.exists())) return null;
  return (await file.json()) as ProjectManifest;
}

/** Permanently remove a project directory (manifest, frames, edits, outputs). */
export async function deleteProject(id: string): Promise<void> {
  await Bun.$`rm -rf ${projectDir(id)}`.quiet();
}

export async function listProjects(): Promise<ProjectManifest[]> {
  await mkdir(PROJECTS_DIR, { recursive: true });
  const glob = new Bun.Glob("*/manifest.json");
  const out: ProjectManifest[] = [];
  for await (const rel of glob.scan({ cwd: PROJECTS_DIR })) {
    const file = Bun.file(join(PROJECTS_DIR, rel));
    out.push((await file.json()) as ProjectManifest);
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** 1-based index -> zero-padded frame filename (matches ffmpeg %04d). */
export function frameName(index: number): string {
  return `frame_${String(index).padStart(4, "0")}.png`;
}

/* ----------------------------------------------------------------------------
 * Veo generation groups.
 *
 * On-disk layout per group (under DATA_DIR/groups/<id>/):
 *   group.json              the group + candidate statuses
 *   candidates/<cid>.mp4    each finished candidate clip
 * ------------------------------------------------------------------------- */

function groupDir(id: string): string {
  return join(GROUPS_DIR, id);
}

export function groupPath(id: string, rel: string): string {
  return join(groupDir(id), rel);
}

function groupJsonPath(id: string): string {
  return groupPath(id, "group.json");
}

export async function ensureGroupDirs(id: string): Promise<void> {
  await mkdir(join(groupDir(id), "candidates"), { recursive: true });
}

export async function saveGroup(g: GenerationGroup): Promise<void> {
  g.updatedAt = new Date().toISOString();
  await mkdir(groupDir(g.id), { recursive: true });
  await Bun.write(groupJsonPath(g.id), JSON.stringify(g, null, 2));
}

export async function loadGroup(id: string): Promise<GenerationGroup | null> {
  const file = Bun.file(groupJsonPath(id));
  if (!(await file.exists())) return null;
  return (await file.json()) as GenerationGroup;
}

export async function listGroups(): Promise<GenerationGroup[]> {
  await mkdir(GROUPS_DIR, { recursive: true });
  const glob = new Bun.Glob("*/group.json");
  const out: GenerationGroup[] = [];
  for await (const rel of glob.scan({ cwd: GROUPS_DIR })) {
    const file = Bun.file(join(GROUPS_DIR, rel));
    out.push((await file.json()) as GenerationGroup);
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
