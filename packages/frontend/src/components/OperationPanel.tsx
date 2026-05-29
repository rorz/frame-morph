/**
 * Operation panel — describe an edit and apply it, FRAME BY FRAME, to the
 * current selection via Nano Banana 2.
 *
 * Each selected frame is edited independently (no cross-frame consistency), so
 * the panel is built to set that expectation clearly: single-frame edits are the
 * sweet spot; multi-frame is allowed but flagged as inconsistent.
 */

import { useState } from "react";
import { Button, Field, TextArea, TextInput, Window } from "./ui.tsx";

export interface OperationDraft {
  label: string;
  prompt: string;
  interlace: { start: number; end: number };
}

export function OperationPanel({
  selectionCount,
  running,
  jobsBusy,
  onRun,
}: {
  selectionCount: number;
  running: boolean;
  /** Whether any edit job is still running (informational; jobs are concurrent). */
  jobsBusy?: boolean;
  onRun: (draft: OperationDraft) => void;
}) {
  const [label, setLabel] = useState("Edit");
  const [prompt, setPrompt] = useState("");
  const [interlaceStart, setInterlaceStart] = useState(0);
  const [interlaceEnd, setInterlaceEnd] = useState(0);

  const none = selectionCount === 0;
  const multi = selectionCount > 1;
  const promptEmpty = prompt.trim() === "";
  const disabled = running || none || promptEmpty;

  const clamp = (n: number) =>
    Math.max(0, Math.min(selectionCount, Math.floor(n) || 0));

  const runLabel = running
    ? "Editing…"
    : none
      ? "Select a frame"
      : multi
        ? `Edit ${selectionCount} frames`
        : "Edit frame";

  return (
    <Window title="Edit" className="flex w-72 flex-col">
      <div className="flex flex-1 flex-col gap-3 p-1.5">
        {/* Live job indicator — edits run in the background; you can queue more. */}
        {jobsBusy && (
          <div className="busy-stripes flex items-center gap-1 bevel-out px-2 py-1 font-mono text-[10px] uppercase tracking-wider text-ink">
            ⧗ Editing in background…
          </div>
        )}

        {/* Selection status — the anchor for what's about to happen. */}
        <div className="bevel-in bg-well px-2 py-1.5">
          <div className="font-mono text-[11px] text-ink">
            {none ? (
              <span className="text-ink-dim">No frames selected</span>
            ) : multi ? (
              <span>
                <span className="font-bold">{selectionCount}</span> frames
                selected
              </span>
            ) : (
              <span>1 frame selected</span>
            )}
          </div>
          <div className="mt-0.5 font-mono text-[9px] leading-snug text-ink-dim">
            {none
              ? "Click a frame in the timeline below."
              : "Each frame is edited independently with the prompt."}
          </div>
        </div>

        <Field label="Prompt (Nano Banana 2)">
          <TextArea
            rows={4}
            value={prompt}
            placeholder="e.g. turn the sky into a stormy noir cityscape"
            onChange={(e) => setPrompt(e.target.value)}
          />
        </Field>

        {/* Multi-frame warning — independent edits won't be consistent. */}
        {multi && (
          <div className="bevel-out bg-chrome-face px-2 py-1.5">
            <div className="font-mono text-[10px] font-bold uppercase tracking-wider text-ink">
              ⚠ Multi-frame edit
            </div>
            <div className="mt-0.5 font-mono text-[9px] leading-snug text-ink">
              Frames are edited one-by-one and independently — results will{" "}
              <span className="font-bold">not</span> be consistent between
              frames and may look wild when played back. Best for single frames.
            </div>
          </div>
        )}

        {/* Interlace only makes sense across a run of frames. */}
        {multi && (
          <div>
            <span className="font-mono text-[10px] uppercase tracking-wider text-ink-dim">
              Interlace — fade edit in/out (frames)
            </span>
            <div className="mt-1 flex gap-2">
              <label className="flex flex-1 items-center gap-1">
                <span className="font-mono text-[10px] text-ink-dim">in</span>
                <TextInput
                  type="number"
                  min={0}
                  max={selectionCount}
                  value={interlaceStart}
                  onChange={(e) => setInterlaceStart(clamp(+e.target.value))}
                  className="w-full"
                />
              </label>
              <label className="flex flex-1 items-center gap-1">
                <span className="font-mono text-[10px] text-ink-dim">out</span>
                <TextInput
                  type="number"
                  min={0}
                  max={selectionCount}
                  value={interlaceEnd}
                  onChange={(e) => setInterlaceEnd(clamp(+e.target.value))}
                  className="w-full"
                />
              </label>
            </div>
          </div>
        )}

        <Field label="Label (optional)">
          <TextInput value={label} onChange={(e) => setLabel(e.target.value)} />
        </Field>

        <Button
          busy={running}
          disabled={disabled}
          className="mt-auto"
          onClick={() =>
            onRun({
              label: label.trim() || "Edit",
              prompt: prompt.trim(),
              interlace: {
                start: clamp(interlaceStart),
                end: clamp(interlaceEnd),
              },
            })
          }
        >
          {runLabel}
        </Button>
      </div>
    </Window>
  );
}
