/**
 * FrameMorph — app shell.
 *
 * Left: project rail (create via upload or Veo, pick a project).
 * Center: source/preview "window" + the filmstrip timeline.
 * Right: operation panel + render controls.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Filmstrip } from "./components/Filmstrip.tsx";
import { GenerationGroups } from "./components/GenerationGroups.tsx";
import {
  type OperationDraft,
  OperationPanel,
} from "./components/OperationPanel.tsx";
import { PreviewPane } from "./components/PreviewPane.tsx";
import { Button, ConfirmDialog, Window } from "./components/ui.tsx";
import { api } from "./lib/api.ts";
import { editCounts, frameVersions } from "./lib/frameEdits.ts";
import { useJobs } from "./lib/useJobs.ts";

export function App() {
  const qc = useQueryClient();
  const [projectId, setProjectId] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [scrubIndex, setScrubIndex] = useState(1);
  // What the Preview pane shows: a timeline frame, or a rendered output video.
  const [preview, setPreview] = useState<
    { kind: "frame" } | { kind: "output"; id: string }
  >({ kind: "frame" });
  // Per-frame chosen version (frame index -> version number). Absent = latest.
  // Remembered while the app is open so scrubbing away and back keeps the pick.
  const [versionPins, setVersionPins] = useState<Map<number, number>>(
    new Map(),
  );
  const pinVersion = (index: number, version: number) =>
    setVersionPins((prev) => new Map(prev).set(index, version));

  const projects = useQuery({ queryKey: ["projects"], queryFn: api.list });
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api.get(projectId!),
    enabled: !!projectId,
  });

  // Veo generation groups. Poll while any candidate is still working.
  const groups = useQuery({
    queryKey: ["groups"],
    queryFn: api.listGroups,
    refetchInterval: (q) => {
      const data = q.state.data;
      const busy = data?.some((g) =>
        g.candidates.some(
          (c) => c.status === "pending" || c.status === "running",
        ),
      );
      return busy ? 2500 : false;
    },
  });

  // Project pending deletion (drives the confirm modal); null = none.
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const deleteProject = useMutation({
    mutationFn: (id: string) => api.deleteProject(id),
    onSuccess: (_d, id) => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      // If we just deleted the open project, clear the workspace.
      if (id === projectId) {
        setProjectId(null);
        setSelected(new Set());
        setScrubIndex(1);
        setPreview({ kind: "frame" });
      }
      setDeleteId(null);
    },
  });

  const upload = useMutation({
    mutationFn: ({ name, file }: { name: string; file: File }) =>
      api.uploadVideo(name, file),
    onSuccess: (m) => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      setProjectId(m.id);
    },
  });

  const createGroup = useMutation({
    mutationFn: ({
      prompt,
      count,
    }: {
      prompt: string;
      count: number;
    }) => api.createGroup("Veo", prompt, count),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["groups"] }),
  });

  const promote = useMutation({
    mutationFn: ({ groupId, cid }: { groupId: string; cid: string }) =>
      api.promoteCandidate(groupId, cid),
    onSuccess: (m) => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      qc.invalidateQueries({ queryKey: ["groups"] });
      setProjectId(m.id);
      setSelected(new Set());
      setScrubIndex(1);
      setPreview({ kind: "frame" });
    },
  });

  // Live multi-job tracking. On a job settling, refresh the manifest so the
  // persisted edit history (version strip, counts) catches up with the live job.
  const { jobs, startJob } = useJobs(() => {
    qc.invalidateQueries({ queryKey: ["project", projectId] });
  });

  const runOp = useMutation({
    mutationFn: async (draft: OperationDraft) => {
      const indices = [...selected].sort((a, b) => a - b);
      const hasInterlace = draft.interlace.start > 0 || draft.interlace.end > 0;
      const op = await api.addOperation(projectId!, {
        label: draft.label,
        prompt: draft.prompt,
        selection: { indices },
        ...(hasInterlace ? { interlace: draft.interlace } : {}),
      });
      // Start a live job (per-frame state + edit URLs), then fire the async run.
      // Concurrent jobs are allowed, so we clear the selection to free the user
      // to queue another edit on different frames immediately.
      startJob(projectId!, op.id, indices);
      setSelected(new Set());
      return api.runOperation(projectId!, op.id);
    },
  });

  const render = useMutation({
    mutationFn: () => api.render(projectId!, true),
    onSuccess: (output) => {
      qc.invalidateQueries({ queryKey: ["project", projectId] });
      // Surface the freshly stitched video, but as an explicit selection the
      // user can switch away from (back to frames) at will.
      setPreview({ kind: "output", id: output.id });
    },
  });

  const m = project.data;
  // The Preview follows explicit selection: a chosen output, else the frame.
  const previewOutput =
    preview.kind === "output"
      ? m?.outputs.find((o) => o.id === preview.id)
      : undefined;

  // Edit versions of the currently scrubbed frame (original + each edit).
  const versions = m ? frameVersions(m, scrubIndex) : [];
  // Per-frame edit counts for the filmstrip badges.
  const counts = m ? editCounts(m) : new Map<number, number>();
  // Latest edited-frame URL per index for live filmstrip thumbnails.
  // A live job's freshly-finished URL takes priority (shows the result the
  // instant SSE reports it done, before the manifest has refetched); otherwise
  // fall back to the persisted manifest edit, cache-busted on updatedAt.
  const editedUrl = (index: number): string | undefined => {
    const live = jobs.liveUrl(index);
    if (live) return live;
    if (!m) return undefined;
    const vs = frameVersions(m, index);
    const latest = vs[vs.length - 1];
    if (!latest || latest.version === 0) return undefined;
    return `${latest.url}?v=${encodeURIComponent(m.updatedAt)}`;
  };
  // Default to the latest version; a remembered per-frame pin overrides it
  // (clamped, so it stays valid if the available versions change).
  const pinned = versionPins.get(scrubIndex);
  const shownVersion =
    pinned != null && pinned < versions.length ? pinned : versions.length - 1;
  const shownVersionUrl =
    versions[shownVersion]?.url ?? api.frameUrl(projectId ?? "", scrubIndex);
  // Cache-bust edited versions (not the original) so live updates show.
  const shownFrameUrl =
    shownVersion > 0 && m
      ? `${shownVersionUrl}?v=${encodeURIComponent(m.updatedAt)}`
      : shownVersionUrl;

  return (
    <div className="flex h-screen flex-col gap-1 bg-mist-300 p-1">
      {/* Top bar */}
      <div className="bevel-out flex items-center justify-between bg-chrome px-3 py-1">
        <span className="font-mono text-[13px] uppercase tracking-[0.35em] text-ink">
          ▚ FrameMorph
        </span>
        <span className="font-mono text-[10px] uppercase tracking-widest text-ink-dim">
          Veo 3.1 × Nano Banana 2
        </span>
      </div>

      <div className="flex min-h-0 flex-1 gap-1">
        {/* Left rail */}
        <div className="flex w-72 flex-col gap-1">
          <Window title="Generate (Veo)" className="min-h-0 flex-1">
            <GenerationGroups
              groups={groups.data ?? []}
              promotingId={
                promote.isPending ? (promote.variables?.cid ?? null) : null
              }
              onGenerate={(prompt, count) =>
                createGroup.mutate({ prompt, count })
              }
              onPromote={(groupId, cid) => promote.mutate({ groupId, cid })}
            />
          </Window>

          <Window title="Projects" className="h-64">
            <UploadButton
              busy={upload.isPending}
              onPick={(file) => upload.mutate({ name: file.name, file })}
            />
            <div className="mt-1 flex flex-1 flex-col gap-1 overflow-y-auto">
              {projects.data?.map((p) => (
                <div key={p.id} className="flex items-stretch gap-1">
                  <Button
                    active={p.id === projectId}
                    className="min-w-0 flex-1 justify-start text-left normal-case"
                    onClick={() => {
                      setProjectId(p.id);
                      setSelected(new Set());
                      setScrubIndex(1);
                      setPreview({ kind: "frame" });
                    }}
                  >
                    <span className="block truncate">{p.name}</span>
                  </Button>
                  <Button
                    className="shrink-0 px-2"
                    title="Delete project"
                    onClick={() => setDeleteId(p.id)}
                  >
                    ✕
                  </Button>
                </div>
              ))}
            </div>
          </Window>
        </div>

        {/* Center */}
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <PreviewPane
            manifest={m}
            projectId={projectId}
            scrubIndex={scrubIndex}
            previewOutput={previewOutput}
            versions={versions}
            shownVersion={shownVersion}
            shownFrameUrl={shownFrameUrl}
            onPickVersion={(v) => pinVersion(scrubIndex, v)}
          />

          <Window title="Timeline" className="h-40">
            {m ? (
              <Filmstrip
                projectId={projectId!}
                frameCount={m.frames.length}
                thumbUrl={api.thumbUrl}
                editedUrl={editedUrl}
                selected={selected}
                scrubIndex={scrubIndex}
                processing={jobs.processing}
                processed={jobs.done}
                errored={jobs.errored}
                editCounts={counts}
                onSelect={(next) => setSelected(next)}
                onScrub={(i) => {
                  setScrubIndex(i);
                  setPreview({ kind: "frame" });
                  // Per-frame version choice is remembered; new frames default
                  // to latest automatically (no pin in the map).
                }}
              />
            ) : (
              <div className="flex h-full items-center justify-center font-mono text-[11px] text-ink-dim">
                No frames
              </div>
            )}
          </Window>
        </div>

        {/* Right */}
        <div className="flex flex-col gap-1">
          <OperationPanel
            selectionCount={selected.size}
            running={runOp.isPending}
            jobsBusy={jobs.busy}
            onRun={(draft) => runOp.mutate(draft)}
          />
          <Window title="Render" className="w-72">
            <Button
              busy={render.isPending}
              disabled={!m}
              onClick={() => render.mutate()}
            >
              {render.isPending ? "Stitching…" : "Stitch Video"}
            </Button>
            {m && (
              <div className="mt-2 font-mono text-[10px] text-ink-dim">
                {m.video.width}×{m.video.height} · {m.video.fps.toFixed(2)}fps ·{" "}
                {m.frames.length} frames · {m.operations.length} ops
              </div>
            )}

            {m && m.outputs.length > 0 && (
              <div className="mt-2 flex flex-col gap-1">
                <span className="font-mono text-[10px] uppercase tracking-wider text-ink-dim">
                  Outputs
                </span>
                {m.outputs.map((o) => (
                  <Button
                    key={o.id}
                    active={preview.kind === "output" && preview.id === o.id}
                    className="justify-between gap-2 normal-case"
                    onClick={() => setPreview({ kind: "output", id: o.id })}
                  >
                    <span>▶ {o.id.slice(0, 6)}</span>
                    <span className="text-ink-dim">
                      {new Date(o.createdAt).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </span>
                  </Button>
                ))}
              </div>
            )}
          </Window>
        </div>
      </div>

      {deleteId && (
        <ConfirmDialog
          title="Delete project"
          danger
          busy={deleteProject.isPending}
          confirmLabel="Delete"
          message={
            <>
              Permanently delete{" "}
              <span className="font-bold">
                {projects.data?.find((p) => p.id === deleteId)?.name ??
                  "this project"}
              </span>
              ? This removes all frames, edits, and renders. This cannot be
              undone.
            </>
          }
          onCancel={() => setDeleteId(null)}
          onConfirm={() => deleteProject.mutate(deleteId)}
        />
      )}
    </div>
  );
}

function UploadButton({
  busy,
  onPick,
}: {
  busy: boolean;
  onPick: (file: File) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      {/* Hidden native input, driven by the styled Win95 button. */}
      <input
        ref={inputRef}
        type="file"
        accept="video/*"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) onPick(file);
          // Reset so re-picking the same file fires onChange again.
          e.target.value = "";
        }}
      />
      <Button
        busy={busy}
        className="w-full justify-center normal-case"
        onClick={() => inputRef.current?.click()}
      >
        {busy ? "Ingesting…" : "▲ Upload video"}
      </Button>
    </>
  );
}
