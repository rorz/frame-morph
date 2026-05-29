/**
 * Veo generation groups — prompt once, fan out into up to 10 concurrent tries.
 *
 * Each group renders as a labelled block in the sidebar; its candidates fill in
 * live (pending → running → done/error) as Veo returns them. A done candidate
 * can be previewed inline and promoted into a full editable project.
 */

import { useState } from "react";
import type {
  CandidateStatus,
  GenerationCandidate,
  GenerationGroup,
} from "../lib/api.ts";
import { api } from "../lib/api.ts";
import { Button, Field, TextArea } from "./ui.tsx";

const STATUS_GLYPH: Record<CandidateStatus, string> = {
  pending: "·",
  running: "…",
  done: "✓",
  error: "✕",
};

export function GenerationGroups({
  groups,
  promotingId,
  onGenerate,
  onPromote,
}: {
  groups: GenerationGroup[];
  /** candidate id currently being promoted (for busy state), if any. */
  promotingId: string | null;
  onGenerate: (prompt: string, count: number) => void;
  onPromote: (groupId: string, candidateId: string) => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [count, setCount] = useState(4);

  return (
    <div className="flex min-h-0 flex-col gap-2">
      <Field label="Veo prompt">
        <TextArea
          rows={2}
          value={prompt}
          placeholder="e.g. a lighthouse in a storm, cinematic"
          onChange={(e) => setPrompt(e.target.value)}
        />
      </Field>

      <div className="flex items-end gap-2">
        <label className="flex flex-1 flex-col gap-1">
          <span className="font-mono text-[10px] uppercase tracking-wider text-ink-dim">
            Tries: {count}
          </span>
          <input
            type="range"
            min={1}
            max={10}
            value={count}
            onChange={(e) => setCount(Number(e.target.value))}
            className="w-full accent-mist-800"
          />
        </label>
        <Button
          disabled={prompt.trim() === ""}
          onClick={() => onGenerate(prompt.trim(), count)}
        >
          Generate
        </Button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
        {groups.map((g) => (
          <GroupBlock
            key={g.id}
            group={g}
            promotingId={promotingId}
            onPromote={onPromote}
          />
        ))}
      </div>
    </div>
  );
}

function GroupBlock({
  group,
  promotingId,
  onPromote,
}: {
  group: GenerationGroup;
  promotingId: string | null;
  onPromote: (groupId: string, candidateId: string) => void;
}) {
  const done = group.candidates.filter((c) => c.status === "done").length;
  return (
    <div className="bevel-in bg-chrome p-1">
      <div className="mb-1 flex items-center justify-between gap-2">
        <span
          className="truncate font-mono text-[10px] text-ink"
          title={group.prompt}
        >
          {group.prompt}
        </span>
        <span className="shrink-0 font-mono text-[9px] text-ink-dim">
          {done}/{group.candidates.length}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-1">
        {group.candidates.map((c) => (
          <CandidateCard
            key={c.id}
            groupId={group.id}
            candidate={c}
            promoting={promotingId === c.id}
            onPromote={onPromote}
          />
        ))}
      </div>
    </div>
  );
}

function CandidateCard({
  groupId,
  candidate,
  promoting,
  onPromote,
}: {
  groupId: string;
  candidate: GenerationCandidate;
  promoting: boolean;
  onPromote: (groupId: string, candidateId: string) => void;
}) {
  const { status } = candidate;
  const working = status === "pending" || status === "running";
  const promoted = !!candidate.promotedProjectId;

  return (
    <div className="flex flex-col gap-1">
      <div
        className={[
          "bevel-in relative aspect-video overflow-hidden bg-well",
          working ? "busy-stripes" : "",
        ].join(" ")}
      >
        {status === "done" && candidate.videoPath ? (
          <video
            src={api.candidateUrl(
              groupId,
              candidate.videoPath.split("/").pop() ?? "",
            )}
            muted
            loop
            playsInline
            // Hover to preview; cheap and tactile. play() may reject if the
            // pointer leaves before it resolves — harmless, so swallow it.
            onMouseEnter={(e) => {
              e.currentTarget.play().catch(() => undefined);
            }}
            onMouseLeave={(e) => {
              e.currentTarget.pause();
              e.currentTarget.currentTime = 0;
            }}
            className="h-full w-full object-cover"
          >
            <track kind="captions" />
          </video>
        ) : (
          <div className="flex h-full items-center justify-center font-mono text-[14px] text-ink">
            {STATUS_GLYPH[status]}
          </div>
        )}
        {promoted && (
          <div className="pointer-events-none absolute right-0 top-0 bevel-out bg-chrome px-1 font-mono text-[8px] uppercase text-ink">
            ✓ used
          </div>
        )}
      </div>

      {status === "error" ? (
        <span
          className="truncate font-mono text-[8px] text-ink-dim"
          title={candidate.error}
        >
          {candidate.error ?? "error"}
        </span>
      ) : (
        <Button
          busy={promoting}
          disabled={status !== "done"}
          className="px-1 py-0.5 text-[9px] normal-case"
          onClick={() => onPromote(groupId, candidate.id)}
        >
          {promoted ? "Promote again" : "Promote"}
        </Button>
      )}
    </div>
  );
}
