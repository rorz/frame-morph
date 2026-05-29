/**
 * Filmstrip — the FCP-style scrubbable timeline of frame thumbnails.
 *
 * Virtualized horizontally with @tanstack/react-virtual so hundreds/thousands
 * of frames stay smooth. Selection model:
 *   - click: select single (sets scrub head)
 *   - shift+click: range from last anchor
 *   - cmd/ctrl+click: toggle individual (sparse multi-select)
 */

import { useVirtualizer } from "@tanstack/react-virtual";
import { useRef } from "react";

const THUMB_W = 96;
const GAP = 4;

export function Filmstrip({
  projectId,
  frameCount,
  thumbUrl,
  editedUrl,
  selected,
  scrubIndex,
  processing,
  processed,
  errored,
  editCounts,
  onSelect,
  onScrub,
}: {
  projectId: string;
  frameCount: number;
  thumbUrl: (projectId: string, index: number) => string;
  /** Latest edited-frame URL for an index, or undefined if never edited. */
  editedUrl?: (index: number) => string | undefined;
  selected: Set<number>;
  scrubIndex: number;
  /** Frames currently being morphed (live). */
  processing?: Set<number>;
  /** Frames that just finished a morph (live). */
  processed?: Set<number>;
  /** Frames that errored during the last/active morph (live). */
  errored?: Set<number>;
  /** Map of frame index -> number of edits applied (persisted history). */
  editCounts?: Map<number, number>;
  onSelect: (next: Set<number>, anchor: number) => void;
  onScrub: (index: number) => void;
}) {
  const parentRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<number>(1);

  const virtualizer = useVirtualizer({
    horizontal: true,
    count: frameCount,
    getScrollElement: () => parentRef.current,
    estimateSize: () => THUMB_W + GAP,
    overscan: 8,
  });

  function handleClick(e: React.MouseEvent, index: number) {
    // Frames being edited by an active job are locked — you can still scrub to
    // preview their (live-updating) state, but not re-select/re-edit them.
    if (processing?.has(index)) {
      onScrub(index);
      return;
    }
    onScrub(index);
    const next = new Set(selected);

    if (e.shiftKey) {
      const start = Math.min(anchorRef.current, index);
      const end = Math.max(anchorRef.current, index);
      // Skip locked frames when range-selecting.
      for (let i = start; i <= end; i++) {
        if (!processing?.has(i)) next.add(i);
      }
    } else if (e.metaKey || e.ctrlKey) {
      if (next.has(index)) next.delete(index);
      else next.add(index);
      anchorRef.current = index;
    } else {
      next.clear();
      next.add(index);
      anchorRef.current = index;
    }
    onSelect(next, index);
  }

  return (
    <div
      ref={parentRef}
      className="h-full w-full overflow-x-auto overflow-y-hidden"
    >
      <div
        className="relative h-full"
        style={{ width: virtualizer.getTotalSize() }}
      >
        {virtualizer.getVirtualItems().map((item) => {
          const index = item.index + 1; // 1-based
          const isSelected = selected.has(index);
          const isScrub = scrubIndex === index;
          const isProcessing = processing?.has(index) ?? false;
          const isProcessed = processed?.has(index) ?? false;
          const isErrored = errored?.has(index) ?? false;
          const edits = editCounts?.get(index) ?? 0;
          const edited = editedUrl?.(index);
          const displaySrc = edited ?? thumbUrl(projectId, index);
          return (
            <button
              type="button"
              key={item.key}
              onClick={(e) => handleClick(e, index)}
              className="absolute top-0 flex h-full flex-col"
              style={{ left: item.start, width: THUMB_W }}
            >
              <div
                className={[
                  "relative flex-1 overflow-hidden bg-mist-200",
                  isSelected ? "selected-noir" : "bevel-in",
                ].join(" ")}
              >
                <img
                  // Edited frames cache-bust on each new edit so the live update
                  // shows immediately rather than serving a stale cached image.
                  src={displaySrc}
                  alt={`frame ${index}`}
                  loading="lazy"
                  className={[
                    "h-full w-full object-cover",
                    // Only grey UNEDITED, unselected frames; edited frames show
                    // in full colour so completed work reads at a glance.
                    isSelected || edited ? "" : "opacity-70 grayscale",
                  ].join(" ")}
                  draggable={false}
                />

                {/* Persisted edit-count badge (top-left). */}
                {edits > 0 && !isProcessing && (
                  <div className="pointer-events-none absolute left-0 top-0 bevel-out bg-chrome px-1 font-mono text-[8px] uppercase leading-tight text-ink">
                    ×{edits}
                  </div>
                )}

                {/* Live morph feedback overlays. */}
                {isProcessing && (
                  <div className="processing-overlay pointer-events-none absolute inset-0 flex items-center justify-center">
                    <span className="bevel-out bg-chrome px-1 font-mono text-[8px] uppercase tracking-wider text-ink">
                      …
                    </span>
                  </div>
                )}
                {!isProcessing && isProcessed && (
                  <div className="pointer-events-none absolute right-0 top-0 bevel-out bg-chrome px-1 font-mono text-[9px] leading-tight text-ink">
                    {isErrored ? "✕" : "✓"}
                  </div>
                )}

                {isScrub && (
                  <div className="pointer-events-none absolute inset-0 ring-2 ring-inset ring-mist-900" />
                )}
              </div>
              <span
                className={[
                  "py-px text-center font-mono text-[9px]",
                  isSelected ? "text-ink" : "text-ink-dim",
                ].join(" ")}
              >
                {String(index).padStart(4, "0")}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
