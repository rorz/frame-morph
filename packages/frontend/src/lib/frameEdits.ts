/**
 * Derive a frame's edit history from a project manifest.
 *
 * Edits are scattered across `runs[].results[]` (each run = one operation over a
 * selection). For a given frame we want its ordered list of *successful* edit
 * versions — original first, then each edit oldest → newest — so the Preview can
 * offer a version strip and the Filmstrip can show an edit count.
 */

import { type ProjectManifest, api } from "./api.ts";

export interface FrameVersion {
  /** 0 = original; 1.. = successive edits. */
  version: number;
  /** Image URL for this version. */
  url: string;
  /** Operation id that produced this edit (undefined for the original). */
  opId?: string;
}

/**
 * Ordered versions for a frame: [original, edit1, edit2, ...].
 * Runs are taken in manifest order (chronological). Only `ok` results count.
 */
export function frameVersions(
  manifest: ProjectManifest,
  index: number,
): FrameVersion[] {
  const versions: FrameVersion[] = [
    { version: 0, url: api.frameUrl(manifest.id, index) },
  ];

  for (const run of manifest.runs) {
    if (run.status !== "complete" && run.status !== "error") continue;
    for (const r of run.results) {
      if (r.index === index && r.status === "ok" && r.path) {
        versions.push({
          version: versions.length,
          url: api.mediaUrl(manifest.id, r.path),
          opId: run.operationId,
        });
      }
    }
  }

  return versions;
}

/** Count of successful edits applied to a frame (excludes the original). */
export function editCount(manifest: ProjectManifest, index: number): number {
  let n = 0;
  for (const run of manifest.runs) {
    if (run.status !== "complete" && run.status !== "error") continue;
    for (const r of run.results) {
      if (r.index === index && r.status === "ok" && r.path) n++;
    }
  }
  return n;
}

/** Map of frame index -> edit count, for the whole project (filmstrip badges). */
export function editCounts(manifest: ProjectManifest): Map<number, number> {
  const counts = new Map<number, number>();
  for (const run of manifest.runs) {
    if (run.status !== "complete" && run.status !== "error") continue;
    for (const r of run.results) {
      if (r.status === "ok" && r.path) {
        counts.set(r.index, (counts.get(r.index) ?? 0) + 1);
      }
    }
  }
  return counts;
}
