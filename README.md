# FrameMorph

Local-first **frame morphing** for AI video. Generate or upload a video, scrub it
on an FCP-style timeline, select frame subsets, ship them as "frame packs" to
**Nano Banana 2** (Gemini image) for editing, and stitch the result back into a
video — all driven by **ffmpeg** locally.

- **Veo 3.1** — generate source videos (via Vertex AI).
- **Nano Banana 2** — edit selected frames with a prompt, with temporal
  consistency strategies wired in from day one.
- **ffmpeg** — split frames, build thumbnails, and re-stitch with original audio.

> UI aesthetic: **Windows 95 Noir** — beveled chrome drained into a monochrome
> `mist` palette.

## Stack

| Layer    | Choice                                                      |
| -------- | ---------------------------------------------------------- |
| Runtime  | Bun                                                        |
| Backend  | Hono — ffmpeg orchestration, SSE progress, media serving   |
| Frontend | Vite + React 19, Tailwind v4, TanStack Query/Virtual       |
| AI       | Vercel `ai` SDK + `@ai-sdk/google-vertex`                  |
| Quality  | Biome (strict), Knip, `tsc`                                |

Why not Cloudflare Workers / Next.js? Workers can't run the `ffmpeg` binary
(no process/filesystem), and the workload is long-running subprocess + job
orchestration, not request-scoped SSR. The media/AI/domain code is
framework-agnostic, so a hosted v2 (CF Containers for ffmpeg + Workers) is a
clean future lift.

## Prerequisites

- [Bun](https://bun.sh) >= 1.3
- `ffmpeg` + `ffprobe` on your `PATH` (`brew install ffmpeg`)
- A GCP project with **Vertex AI** enabled (only needed for live AI; see stub
  mode below)

## Setup

```sh
bun install
cp .env.example .env   # then fill in Vertex details
```

### Vertex AI auth (service account)

1. Create a service account with the **Vertex AI User** role.
2. Download its JSON key.
3. In `.env`:

   ```sh
   GOOGLE_VERTEX_PROJECT=your-gcp-project-id
   GOOGLE_VERTEX_LOCATION=us-central1
   GOOGLE_APPLICATION_CREDENTIALS=/absolute/path/to/service-account.json
   ```

The environment is validated at startup (via `@t3-oss/env-core`); a bad config
fails fast with a clear message.

### Offline / stub mode

To run the whole pipeline with **no Vertex calls** (edits become pass-through,
Veo generation disabled), set:

```sh
AI_STUB=true
```

Great for developing the timeline UI and the ffmpeg pipeline against a local
video.

## Run

```sh
bun run dev          # backend (:8787) + frontend (:5173) together
# or individually:
bun run dev:backend
bun run dev:frontend
```

Open http://localhost:5173.

## Workflow

1. **Create a project** — upload a video, or generate one with a Veo prompt.
   ffmpeg splits it into frames + thumbnails.
2. **Scrub the timeline** — click a frame to set the scrub head.
   - `shift+click` → range select
   - `cmd/ctrl+click` → toggle individual frames (sparse select)
3. **Define a frame pack** — write a Nano Banana prompt, pick a pack mode and a
   consistency strategy, then **Run Morph**.
4. **Render** — composite edited frames over the originals and stitch back into
   a video (original audio is muxed in).

### Consistency strategies

| Strategy | Behaviour                                                          |
| -------- | ----------------------------------------------------------------- |
| `none`   | Edit frames independently (fastest; may flicker).                 |
| `chain`  | Feed the previous **edited** frame as a reference into the next.  |
| `anchor` | Feed one fixed reference (anchor frame's edit) into every frame.  |

## Quality gate

```sh
bun run check        # biome --write + tsc + knip --fix
bun run lint         # biome (report only)
bun run typecheck
bun run knip
```

## Layout

```
packages/
  backend/
    src/
      ai/        provider + image (Nano Banana) + video (Veo) engines
      media/     ffmpeg/ffprobe wrappers (Bun.spawn)
      domain/    types, store (fs + manifest), operations, service
      routes/    Hono projects + media routes
      env.ts     validated environment
  frontend/
    src/
      components/  Win95-noir UI primitives, Filmstrip, OperationPanel
      lib/         typed API client
      styles/      theme.css (mist palette + bevel utilities)
```

Project data lives under `packages/backend/data/projects/<id>/` (gitignored):
`manifest.json`, `source.<ext>`, `frames/`, `thumbs/`, `edits/<opId>/`,
`outputs/`.
