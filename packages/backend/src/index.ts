/**
 * FrameMorph backend — Cloudflare Worker entry.
 *
 * Native fetch handler + a tiny URLPattern router (no framework). Long-running
 * jobs (morphs, Veo groups) run inside the per-project ProjectHub Durable
 * Object so they survive the HTTP response and stream progress over WebSockets.
 *
 * Exports the Durable Object classes the runtime needs: FfmpegContainer (the
 * ffmpeg media Container) and ProjectHub (progress + job runner).
 */

import * as service from "./domain/service.ts";
import { getObject, initStore } from "./domain/store.ts";
import { initEnv, internalTokenAsync } from "./env.ts";
import { errInfo, log } from "./log.ts";
import { initFfmpeg } from "./media/ffmpeg.ts";

export { FfmpegContainer } from "./media/container.ts";
export { ProjectHub } from "./hub.ts";

/* ---- tiny router ---- */

type Handler = (
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  params: Record<string, string>,
) => Promise<Response> | Response;

interface Route {
  method: string;
  pattern: URLPattern;
  handler: Handler;
}

const routes: Route[] = [];
const route = (method: string, path: string, handler: Handler) =>
  routes.push({
    method,
    pattern: new URLPattern({ pathname: path }),
    handler,
  });

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
const noContent = () => new Response(null, { status: 204 });
const badRequest = (msg: string) => json({ error: msg }, 400);
const notFound = () => json({ error: "not found" }, 404);

/* ---- validation helpers (replacing zod) ---- */

function asPositiveIntArray(v: unknown): number[] | null {
  if (!Array.isArray(v) || v.length === 0) return null;
  const out: number[] = [];
  for (const n of v) {
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1) return null;
    out.push(n);
  }
  return out;
}

/* ---- DO helpers ---- */

function hub(env: Env, projectId: string) {
  return env.PROJECT_HUB.get(env.PROJECT_HUB.idFromName(projectId));
}

/* ---- Project routes ---- */

route("POST", "/api/projects", async (req) => {
  const contentType = req.headers.get("content-type") ?? "";
  if (contentType.includes("multipart/form-data")) {
    const form = await req.formData();
    const file = form.get("video");
    const name = String(form.get("name") ?? "Untitled");
    if (!(file instanceof File)) return badRequest("missing video");
    const manifest = await service.createFromUpload(
      name,
      file.name,
      await file.arrayBuffer(),
    );
    return json(manifest, 201);
  }
  const body = (await req.json().catch(() => ({}))) as {
    name?: string;
    prompt?: string;
  };
  if (!(body.name && body.prompt)) return badRequest("name and prompt required");
  const manifest = await service.createFromVeo(body.name, body.prompt);
  return json(manifest, 201);
});

route("GET", "/api/projects", async () => json(await service.list()));

route("GET", "/api/projects/:id", async (_req, _env, _ctx, p) => {
  const m = await service.get(p.id!);
  return m ? json(m) : notFound();
});

route("DELETE", "/api/projects/:id", async (_req, _env, _ctx, p) => {
  await service.deleteProject(p.id!);
  return noContent();
});

route("POST", "/api/projects/:id/operations", async (req, _env, _ctx, p) => {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const indices = asPositiveIntArray(
    (body.selection as { indices?: unknown })?.indices,
  );
  if (typeof body.label !== "string" || !body.label) {
    return badRequest("label required");
  }
  if (typeof body.prompt !== "string" || !body.prompt) {
    return badRequest("prompt required");
  }
  if (!indices) return badRequest("selection.indices must be positive ints");
  const op = await service.addOperation(p.id!, {
    label: body.label,
    prompt: body.prompt,
    selection: { indices },
    interlace: body.interlace as { start: number; end: number } | undefined,
  });
  return json(op, 201);
});

route(
  "POST",
  "/api/projects/:id/operations/:opId/run",
  async (_req, env, ctx, p) => {
    // Persist a "running" run, then run the job inside the project's DO so it
    // survives this response (no HTTP timeout) and streams progress over WS.
    const started = await service.startOperationJob(p.id!, p.opId!);
    ctx.waitUntil(hub(env, p.id!).runOperation(p.id!, p.opId!));
    return json(started, 202);
  },
);

route("POST", "/api/projects/:id/render", async (req, _env, _ctx, p) => {
  const body = (await req.json().catch(() => ({}))) as { composite?: boolean };
  const output = await service.render(p.id!, {
    composite: body.composite !== false,
  });
  return json(output, 201);
});

/* ---- Group routes ---- */

route("POST", "/api/groups", async (req, env, ctx) => {
  const body = (await req.json().catch(() => ({}))) as {
    name?: string;
    prompt?: string;
    count?: number;
  };
  if (!body.prompt) return badRequest("prompt required");
  const group = await service.createGroup(
    body.name || "Veo",
    body.prompt,
    typeof body.count === "number" ? body.count : 4,
  );
  // Run the Veo tries inside the group's DO (keyed by group id).
  const groupHub = env.PROJECT_HUB.get(
    env.PROJECT_HUB.idFromName(group.id),
  );
  ctx.waitUntil(groupHub.runGroup(group.id));
  return json(group, 201);
});

route("GET", "/api/groups", async () => json(await service.listGroups()));

route("GET", "/api/groups/:id", async (_req, _env, _ctx, p) => {
  const g = await service.getGroup(p.id!);
  return g ? json(g) : notFound();
});

route(
  "POST",
  "/api/groups/:id/candidates/:cid/promote",
  async (_req, _env, _ctx, p) => {
    const project = await service.promoteCandidate(p.id!, p.cid!);
    return json(project, 201);
  },
);

/* ---- Progress WebSocket ---- */
// GET /api/ws/:scope/:id  (scope = "op" | "group", id = op/group id)
// For ops, the project DO is keyed by project id passed as ?project=.
route("GET", "/api/ws/:scope/:id", (req, env, _ctx, p) => {
  if (req.headers.get("upgrade") !== "websocket") {
    return badRequest("expected websocket");
  }
  const url = new URL(req.url);
  const key = url.searchParams.get("project") ?? p.id!;
  // Forward the raw upgrade request to the DO via fetch() (RPC can't carry a
  // WebSocket). Pass the channel the client wants to subscribe to.
  const wsReq = new Request(
    `https://hub/?channel=${encodeURIComponent(`${p.scope}:${p.id}`)}`,
    req,
  );
  return hub(env, key).fetch(wsReq);
});

/* ---- Media serving (R2 + Range) ---- */

const UNSAFE = /\.\.|[\\]/;
const safe = (s: string) => !UNSAFE.test(s);

async function serveR2(
  req: Request,
  key: string,
  fallbackType?: string,
): Promise<Response> {
  const range = req.headers.get("range") ?? undefined;
  const obj = await getObject(key, range ? { range: parseRange(range) } : undefined);
  if (!obj) return notFound();
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  if (fallbackType && !headers.has("content-type")) {
    headers.set("content-type", fallbackType);
  }
  headers.set("accept-ranges", "bytes");
  // R2 range read returns the partial body + range info.
  const r2range = (obj as R2ObjectBody & { range?: R2Range }).range;
  if (range && r2range && "offset" in r2range) {
    const start = r2range.offset ?? 0;
    const len = r2range.length ?? obj.size - start;
    headers.set(
      "content-range",
      `bytes ${start}-${start + len - 1}/${obj.size}`,
    );
    headers.set("content-length", String(len));
    return new Response(obj.body, { status: 206, headers });
  }
  return new Response(obj.body, { headers });
}

function parseRange(header: string): R2Range | undefined {
  const m = /bytes=(\d*)-(\d*)/.exec(header);
  if (!m) return undefined;
  const start = m[1] ? Number(m[1]) : undefined;
  const end = m[2] ? Number(m[2]) : undefined;
  if (start !== undefined && end !== undefined) {
    return { offset: start, length: end - start + 1 };
  }
  if (start !== undefined) return { offset: start };
  if (end !== undefined) return { suffix: end };
  return undefined;
}

route("GET", "/media/:projectId/frames/:name", (req, _e, _c, p) =>
  safe(p.name!)
    ? serveR2(req, `projects/${p.projectId}/frames/${p.name}`, "image/png")
    : badRequest("bad name"),
);
route("GET", "/media/:projectId/thumbs/:name", (req, _e, _c, p) =>
  safe(p.name!)
    ? serveR2(req, `projects/${p.projectId}/thumbs/${p.name}`, "image/png")
    : badRequest("bad name"),
);
route("GET", "/media/:projectId/edits/:opId/:name", (req, _e, _c, p) =>
  safe(p.opId!) && safe(p.name!)
    ? serveR2(
        req,
        `projects/${p.projectId}/edits/${p.opId}/${p.name}`,
        "image/png",
      )
    : badRequest("bad name"),
);
route("GET", "/media/:projectId/outputs/:name", (req, _e, _c, p) =>
  safe(p.name!)
    ? serveR2(req, `projects/${p.projectId}/outputs/${p.name}`, "video/mp4")
    : badRequest("bad name"),
);
route("GET", "/media/:projectId/source", async (req, _e, _c, p) => {
  const m = await service.get(p.projectId!);
  if (!m) return notFound();
  return serveR2(req, `projects/${p.projectId}/${m.videoPath}`, "video/mp4");
});
route("GET", "/media/groups/:groupId/candidates/:name", (req, _e, _c, p) =>
  safe(p.name!)
    ? serveR2(
        req,
        `groups/${p.groupId}/candidates/${p.name}`,
        "video/mp4",
      )
    : badRequest("bad name"),
);

route("GET", "/api/health", () => json({ ok: true, name: "frame-morph" }));

/* ---- Internal R2 I/O for the ffmpeg Container ---- */
// The Container streams bytes to/from R2 via these routes (it can't hold the R2
// binding). Guarded by a per-process bearer token passed to the Container in
// each job, so the routes aren't an open proxy. Keys are passed url-encoded.

let INTERNAL_TOKEN = "";
function r2Authed(req: Request): boolean {
  const auth = req.headers.get("authorization");
  return !!INTERNAL_TOKEN && auth === `Bearer ${INTERNAL_TOKEN}`;
}

route("GET", "/internal/r2/:key", async (req, env, _c, p) => {
  if (!r2Authed(req)) return json({ error: "unauthorized" }, 401);
  const obj = await env.MEDIA.get(decodeURIComponent(p.key!));
  if (!obj) return notFound();
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  return new Response(obj.body, { headers });
});

route("PUT", "/internal/r2/:key", async (req, env, _c, p) => {
  if (!r2Authed(req)) return json({ error: "unauthorized" }, 401);
  await env.MEDIA.put(decodeURIComponent(p.key!), req.body, {
    httpMetadata: {
      contentType: req.headers.get("content-type") ?? "application/octet-stream",
    },
  });
  return json({ ok: true });
});

/* ---- Worker entry ---- */

let inited = false;
async function ensureInit(req: Request, env: Env): Promise<void> {
  if (inited) return;
  initEnv(env);
  initStore(env.MEDIA);
  INTERNAL_TOKEN = await internalTokenAsync();
  // The Container reaches the Worker's /internal/r2 routes via this base URL.
  // In dev (Docker), the host is reachable at host.docker.internal; the Worker
  // origin's port is what the container should call back to.
  const origin = new URL(req.url);
  const callbackBase =
    env.CALLBACK_BASE ||
    `http://host.docker.internal:${origin.port || "8787"}`;
  initFfmpeg({
    binding: env.FFMPEG as unknown as DurableObjectNamespace<
      import("./media/container.ts").FfmpegContainer
    >,
    callbackBase,
    token: INTERNAL_TOKEN,
  });
  inited = true;
}

export default {
  async fetch(req, env, ctx): Promise<Response> {
    await ensureInit(req, env);
    try {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const match = r.pattern.exec(req.url);
        if (!match) continue;
        return await r.handler(
          req,
          env,
          ctx,
          match.pathname.groups as Record<string, string>,
        );
      }
      return notFound();
    } catch (err) {
      log.error(
        { sys: "http", method: req.method, url: req.url, ...errInfo(err) },
        "unhandled error",
      );
      return json(
        { error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  },
} satisfies ExportedHandler<Env>;
