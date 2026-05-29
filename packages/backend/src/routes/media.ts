/**
 * Media serving — frames, thumbnails, edited frames, source video, and renders.
 *
 * Bun.file supports HTTP range requests natively, so the source video and
 * renders stream/scrub correctly in the browser <video> element.
 *
 * Routes (mounted at /media):
 *   /:projectId/frames/:name
 *   /:projectId/thumbs/:name
 *   /:projectId/edits/:opId/:name
 *   /:projectId/source
 *   /:projectId/outputs/:name
 */

import { Hono } from "hono";
import { groupPath, loadManifest, projectPath } from "../domain/store.ts";

export const mediaRoute = new Hono();

/** Guard against path traversal in user-influenced segments. */
const UNSAFE_SEGMENT = /\.\.|[/\\]/;
function safe(name: string): boolean {
  return !UNSAFE_SEGMENT.test(name);
}

async function serve(c: import("hono").Context, rel: string) {
  const projectId = c.req.param("projectId")!;
  const file = Bun.file(projectPath(projectId, rel));
  if (!(await file.exists())) return c.notFound();
  return new Response(file);
}

mediaRoute.get("/:projectId/frames/:name", (c) => {
  const name = c.req.param("name")!;
  if (!safe(name)) return c.text("bad name", 400);
  return serve(c, `frames/${name}`);
});

mediaRoute.get("/:projectId/thumbs/:name", (c) => {
  const name = c.req.param("name")!;
  if (!safe(name)) return c.text("bad name", 400);
  return serve(c, `thumbs/${name}`);
});

mediaRoute.get("/:projectId/edits/:opId/:name", (c) => {
  const opId = c.req.param("opId")!;
  const name = c.req.param("name")!;
  if (!(safe(opId) && safe(name))) return c.text("bad name", 400);
  return serve(c, `edits/${opId}/${name}`);
});

mediaRoute.get("/:projectId/outputs/:name", (c) => {
  const name = c.req.param("name")!;
  if (!safe(name)) return c.text("bad name", 400);
  return serve(c, `outputs/${name}`);
});

mediaRoute.get("/:projectId/source", async (c) => {
  const projectId = c.req.param("projectId")!;
  const manifest = await loadManifest(projectId);
  if (!manifest) return c.notFound();
  const file = Bun.file(projectPath(projectId, manifest.videoPath));
  if (!(await file.exists())) return c.notFound();
  return new Response(file);
});

/* Veo generation-group candidate clips (live preview before promotion). */
mediaRoute.get("/groups/:groupId/candidates/:name", async (c) => {
  const name = c.req.param("name")!;
  if (!safe(name)) return c.text("bad name", 400);
  const file = Bun.file(
    groupPath(c.req.param("groupId")!, `candidates/${name}`),
  );
  if (!(await file.exists())) return c.notFound();
  return new Response(file);
});
