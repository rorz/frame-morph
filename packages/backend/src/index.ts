/**
 * FrameMorph backend — Hono server.
 *
 * Orchestrates the media engine (ffmpeg), AI engine (Vertex / Nano Banana +
 * Veo), and the project store. Long-running work (split, edit, stitch) runs in
 * the process and streams progress over SSE. Local-first, single user.
 */

import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { env } from "./env.ts";
import { errInfo, log } from "./log.ts";
import { groupsRoute } from "./routes/groups.ts";
import { mediaRoute } from "./routes/media.ts";
import { projectsRoute } from "./routes/projects.ts";

const app = new Hono();

// Route Hono's request logger through pino at DEBUG, so the chatty per-request
// lines (e.g. the 2.5s group polls) only appear when LOG_LEVEL=debug.
const httpLog = log.child({ sys: "http" });
app.use(
  "*",
  logger((msg, ...rest) => httpLog.debug({ rest }, msg)),
);
app.use("/api/*", cors());

// Surface any error thrown inside a route handler (otherwise Hono returns a
// bare 500 and the cause is lost). This is the safety net for swallowed errors.
app.onError((err, c) => {
  log.error(
    { sys: "http", method: c.req.method, path: c.req.path, ...errInfo(err) },
    "unhandled route error",
  );
  return c.json(
    { error: err instanceof Error ? err.message : String(err) },
    500,
  );
});

app.get("/api/health", (c) => c.json({ ok: true, name: "frame-morph" }));

app.route("/api/projects", projectsRoute);
app.route("/api/groups", groupsRoute);
app.route("/media", mediaRoute);

const port = env.BACKEND_PORT;

export default {
  port,
  fetch: app.fetch,
  // Allow large video uploads.
  maxRequestBodySize: 1024 * 1024 * 1024,
  // Model calls (image edits, multi-frame morphs, Veo) routinely exceed Bun's
  // default 10s idleTimeout. Allow long-running requests to complete instead of
  // dropping the socket mid-edit. 255s is Bun's max.
  idleTimeout: 255,
};

log.info(
  { sys: "server", port },
  `backend listening on http://localhost:${port}`,
);
