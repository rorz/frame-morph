/**
 * Veo generation-group API.
 *
 * POST   /                              create a group + fire N concurrent tries
 * GET    /                              list groups
 * GET    /:id                           get a group (candidate statuses)
 * GET    /:id/events                    SSE stream of candidate updates
 * POST   /:id/candidates/:cid/promote   promote a candidate into a project
 */

import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import * as service from "../domain/service.ts";

export const groupsRoute = new Hono();

const createSchema = z.object({
  name: z.string().min(1).default("Veo"),
  prompt: z.string().min(1),
  count: z.number().int().min(1).max(10).default(4),
});

groupsRoute.post("/", async (c) => {
  const parsed = createSchema.safeParse(await c.req.json());
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
  const group = await service.createGroup(
    parsed.data.name,
    parsed.data.prompt,
    parsed.data.count,
  );
  return c.json(group, 201);
});

groupsRoute.get("/", async (c) => c.json(await service.listGroups()));

groupsRoute.get("/:id", async (c) => {
  const g = await service.getGroup(c.req.param("id"));
  return g ? c.json(g) : c.notFound();
});

groupsRoute.get("/:id/events", (c) => {
  const groupId = c.req.param("id");
  return streamSSE(c, async (stream) => {
    let open = true;
    const unsub = service.subscribeGroup(groupId, (e) => {
      if (!open) return;
      stream
        .writeSSE({ event: e.type, data: JSON.stringify(e) })
        .catch(() => undefined);
    });
    stream.onAbort(() => {
      open = false;
      unsub();
    });
    while (open) await stream.sleep(1000);
  });
});

groupsRoute.post("/:id/candidates/:cid/promote", async (c) => {
  const project = await service.promoteCandidate(
    c.req.param("id"),
    c.req.param("cid"),
  );
  return c.json(project, 201);
});
