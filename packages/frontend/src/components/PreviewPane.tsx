/**
 * Preview pane — shows the scrubbed frame (with an edit-version strip) or a
 * selected rendered output video. The version strip lets you step through a
 * frame's edit history: Original, v1, v2, ...
 */

import type { ProjectManifest, RenderOutput } from "../lib/api.ts";
import { api } from "../lib/api.ts";
import type { FrameVersion } from "../lib/frameEdits.ts";
import { Button, Window } from "./ui.tsx";

export function PreviewPane({
  manifest,
  projectId,
  scrubIndex,
  previewOutput,
  versions,
  shownVersion,
  shownFrameUrl,
  onPickVersion,
}: {
  manifest?: ProjectManifest;
  projectId: string | null;
  scrubIndex: number;
  previewOutput?: RenderOutput;
  versions: FrameVersion[];
  shownVersion: number;
  shownFrameUrl: string;
  onPickVersion: (version: number) => void;
}) {
  const title = previewOutput
    ? `Preview — Output ${previewOutput.id.slice(0, 6)}`
    : `Preview — Frame ${String(scrubIndex).padStart(4, "0")}${versionSuffix(
        versions.length,
        shownVersion,
      )}`;

  return (
    <Window title={title} className="min-h-0 flex-1">
      <div className="flex min-h-0 flex-1 flex-col bg-well">
        <div className="flex min-h-0 flex-1 items-center justify-center p-2">
          {manifest ? (
            previewOutput ? (
              <video
                key={previewOutput.id}
                src={api.outputUrl(
                  projectId ?? "",
                  previewOutput.path.split("/").pop() ?? "",
                )}
                controls
                autoPlay
                className="max-h-full max-w-full bevel-in"
              >
                <track kind="captions" />
              </video>
            ) : (
              <img
                src={shownFrameUrl}
                alt={`frame ${scrubIndex} v${shownVersion}`}
                className="max-h-full max-w-full bevel-in object-contain"
              />
            )
          ) : (
            <span className="font-mono text-[11px] text-ink-dim">
              Select or create a project
            </span>
          )}
        </div>

        {!previewOutput && versions.length > 1 && (
          <div className="flex items-center gap-1 border-mist-400 border-t bg-chrome px-2 py-1">
            <span className="mr-1 font-mono text-[10px] text-ink-dim uppercase tracking-wider">
              Versions
            </span>
            {versions.map((v) => (
              <Button
                key={v.version}
                active={v.version === shownVersion}
                className="px-2 py-0.5 text-[10px] normal-case"
                onClick={() => onPickVersion(v.version)}
              >
                {v.version === 0 ? "Original" : `v${v.version}`}
              </Button>
            ))}
          </div>
        )}
      </div>
    </Window>
  );
}

function versionSuffix(count: number, shown: number): string {
  if (count <= 1) return "";
  return shown === 0 ? " · Original" : ` · v${shown}`;
}
