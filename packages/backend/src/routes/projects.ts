/**
 * Project API.
 *
 * POST   /                         create from upload (multipart) OR Veo (json)
 * GET    /                         list projects
 * GET    /:id                      get manifest
 * POST   /:id/operations          add an operation
 * POST   /:id/operations/:opId/run run an operation (returns final run)
 * GET    /:id/operations/:opId/events  SSE progress stream
 * POST   /:id/render              stitch frames into a video
 */

import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import * as service from "../domain/service.ts";

export const projectsRoute = new Hono();

const selectionSchema = z.object({
  indices: z.array(z.number().int().positive()).min(1),
});

const operationSchema = z.object({
  label: z.string().min(1),
  selection: selectionSchema,
  prompt: z.string().min(1),
  interlace: z
    .object({
      start: z.number().int().min(0).max(100),
      end: z.number().int().min(0).max(100),
    })
    .optional(),
});

const veoSchema = z.object({
  name: z.string().min(1),
  prompt: z.string().min(1),
});

/** Create: multipart (upload) or JSON (Veo). */
projectsRoute.post("/", async (c) => {
  const contentType = c.req.header("content-type") ?? "";

  if (contentType.includes("multipart/form-data")) {
    const form = await c.req.formData();
    const file = form.get("video");
    const name = String(form.get("name") ?? "Untitled");
    if (!(file instanceof File)) return c.json({ error: "missing video" }, 400);
    const manifest = await service.createFromUpload(
      name,
      file.name,
      await file.arrayBuffer(),
    );
    return c.json(manifest, 201);
  }

  const parsed = veoSchema.safeParse(await c.req.json());
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
  const manifest = await service.createFromVeo(
    parsed.data.name,
    parsed.data.prompt,
  );
  return c.json(manifest, 201);
});

projectsRoute.get("/", async (c) => c.json(await service.list()));

projectsRoute.get("/:id", async (c) => {
  const m = await service.get(c.req.param("id"));
  return m ? c.json(m) : c.notFound();
});

projectsRoute.delete("/:id", async (c) => {
  await service.deleteProject(c.req.param("id"));
  return c.body(null, 204);
});

projectsRoute.post("/:id/operations", async (c) => {
  const parsed = operationSchema.safeParse(await c.req.json());
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
  const op = await service.addOperation(c.req.param("id"), parsed.data);
  return c.json(op, 201);
});

projectsRoute.post("/:id/operations/:opId/run", async (c) => {
  const projectId = c.req.param("id");
  const opId = c.req.param("opId");
  // Fire-and-forget: morphs can run for minutes (esp. multi-frame), which would
  // outlast any HTTP timeout. Kick off the job in the background and let the
  // client follow progress over SSE (/events) + a final query invalidation.
  // Returns 202 Accepted with the operation id once the job has started.
  const started = await service.startOperationJob(projectId, opId);
  return c.json(started, 202);
});

/** SSE progress stream for a running operation. */
projectsRoute.get("/:id/operations/:opId/events", (c) => {
  const opId = c.req.param("opId");
  return streamSSE(c, async (stream) => {
    let open = true;
    const unsub = service.subscribe(opId, (e) => {
      if (!open) return;
      stream
        .writeSSE({ event: e.type, data: JSON.stringify(e) })
        .catch(() => undefined);
    });
    stream.onAbort(() => {
      open = false;
      unsub();
    });
    // Hold the stream open until aborted.
    while (open) await stream.sleep(1000);
  });
});

projectsRoute.post("/:id/render", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const composite = body?.composite !== false;
  const output = await service.render(c.req.param("id"), { composite });
  return c.json(output, 201);
});
