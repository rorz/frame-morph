/**
 * Edit jobs — live, per-frame tracking of running edit operations.
 *
 * A "job" is one edit operation over a set of frames. While it runs, its frames
 * are processing (locked from re-selection) and then flip to done — at which
 * point we show the edited result IMMEDIATELY, without waiting for a manifest
 * refetch, by constructing the deterministic edit URL (edits/<opId>/frame_N.png)
 * and cache-busting it.
 *
 * Multiple jobs can run concurrently; the hook exposes the union of their state
 * so the timeline reflects everything in flight at once.
 */

import { useCallback, useRef, useState } from "react";
import { api } from "./api.ts";

export type JobFrameStatus = "processing" | "done" | "error";

export interface Job {
  opId: string;
  projectId: string;
  /** Per-frame status for this job's selection. */
  frames: Map<number, JobFrameStatus>;
  /** Edited-frame URL (cache-busted) once a frame is done. */
  urls: Map<number, string>;
  active: boolean;
}

interface ProgressEvent {
  type: "progress" | "done" | "error";
  lastIndex?: number;
  message?: string;
}

export interface JobsView {
  /** Frames currently being processed by ANY active job. */
  processing: Set<number>;
  /** Frames completed (ok) by any job this session. */
  done: Set<number>;
  /** Frames that errored. */
  errored: Set<number>;
  /** Live edited-frame URL for a frame (most recent job wins). */
  liveUrl: (index: number) => string | undefined;
  /** Whether any job is still running. */
  busy: boolean;
}

/** Collapse all jobs into a single per-frame view for the timeline. */
function buildView(jobs: Map<string, Job>): JobsView {
  const processing = new Set<number>();
  const done = new Set<number>();
  const errored = new Set<number>();
  const urlByIndex = new Map<number, string>();
  let busy = false;

  for (const job of jobs.values()) {
    if (job.active) busy = true;
    for (const [idx, status] of job.frames) {
      if (status === "processing") processing.add(idx);
      else if (status === "error") errored.add(idx);
      else done.add(idx);
    }
    for (const [idx, url] of job.urls) urlByIndex.set(idx, url);
  }
  // A frame still processing in one job shouldn't read as done from another.
  for (const idx of processing) done.delete(idx);

  return {
    processing,
    done,
    errored,
    busy,
    liveUrl: (index) =>
      processing.has(index) ? undefined : urlByIndex.get(index),
  };
}

export function useJobs(onJobSettled?: () => void): {
  jobs: JobsView;
  startJob: (projectId: string, opId: string, indices: number[]) => void;
} {
  const [, force] = useState(0);
  const rerender = useCallback(() => force((n) => n + 1), []);
  const jobsRef = useRef<Map<string, Job>>(new Map());
  const socketsRef = useRef<Map<string, WebSocket>>(new Map());

  const startJob = useCallback(
    (projectId: string, opId: string, indices: number[]) => {
      const job: Job = {
        opId,
        projectId,
        frames: new Map(indices.map((i) => [i, "processing"])),
        urls: new Map(),
        active: true,
      };
      jobsRef.current.set(opId, job);
      rerender();

      const ws = new WebSocket(api.opWsUrl(projectId, opId));
      socketsRef.current.set(opId, ws);

      const bust = `?v=${Date.now()}`;

      const settle = () => {
        if (!job.active) return;
        job.active = false;
        ws.close();
        socketsRef.current.delete(opId);
        rerender();
        onJobSettled?.();
      };

      ws.addEventListener("message", (raw) => {
        let msg: { channel: string; event: ProgressEvent };
        try {
          msg = JSON.parse(raw.data as string);
        } catch {
          return;
        }
        const evt = msg.event;
        if (evt.type === "done" || evt.type === "error") {
          settle();
          return;
        }
        if (evt.lastIndex == null) return;
        const idx = evt.lastIndex;
        job.frames.set(idx, "done");
        job.urls.set(idx, api.editUrl(projectId, opId, idx) + bust);
        rerender();
      });

      ws.addEventListener("close", settle);
      ws.addEventListener("error", settle);
    },
    [onJobSettled, rerender],
  );

  return { jobs: buildView(jobsRef.current), startJob };
}
