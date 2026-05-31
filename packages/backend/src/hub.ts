/**
 * ProjectHub — a Durable Object per project that:
 *   1. Runs edit/render/group jobs durably (they survive the HTTP response).
 *   2. Broadcasts live progress to subscribed WebSocket clients.
 *
 * The service layer publishes progress via `setPublisher`; while a job runs
 * inside this DO, the publisher is wired to this instance's `broadcast`, so
 * events reach the right sockets with no cross-isolate hop. Clients connect via
 * `GET .../ws?channel=op:<id>` and receive `{channel, event}` JSON messages.
 */

import { DurableObject } from "cloudflare:workers";
import * as service from "./domain/service.ts";
import { initStore } from "./domain/store.ts";
import { initEnv, internalTokenAsync } from "./env.ts";
import type { FfmpegContainer } from "./media/container.ts";
import { initFfmpeg } from "./media/ffmpeg.ts";

interface Client {
  socket: WebSocket;
  channel: string;
}

export class ProjectHub extends DurableObject<Env> {
  private clients = new Set<Client>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Bind the singletons to this isolate's env so service/store/ffmpeg work.
    initEnv(env);
    initStore(env.MEDIA);
    // Jobs run inside the DO; the Container calls back to the Worker for R2 I/O.
    void internalTokenAsync().then((token: string) =>
      initFfmpeg({
        binding:
          env.FFMPEG as unknown as DurableObjectNamespace<FfmpegContainer>,
        callbackBase:
          env.CALLBACK_BASE || "http://host.docker.internal:8787",
        token,
      }),
    );
    // Route every progress event published by the service to our sockets.
    service.setPublisher((channel, event) => this.broadcast(channel, event));
  }

  /**
   * Handle the WebSocket upgrade directly (NOT via an RPC method — a Response
   * carrying a WebSocket can't be serialized across the RPC boundary). The
   * entry forwards the raw Request here via `stub.fetch(request)`. The channel
   * to subscribe to is passed as `?channel=op:<id>` etc.
   */
  override async fetch(request: Request): Promise<Response> {
    const channel = new URL(request.url).searchParams.get("channel") ?? "";
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    server.accept();
    const entry: Client = { socket: server, channel };
    this.clients.add(entry);
    server.addEventListener("close", () => this.clients.delete(entry));
    server.addEventListener("error", () => this.clients.delete(entry));
    return new Response(null, { status: 101, webSocket: client });
  }

  private broadcast(channel: string, event: unknown): void {
    const msg = JSON.stringify({ channel, event });
    for (const c of this.clients) {
      if (c.channel !== channel) continue;
      try {
        c.socket.send(msg);
      } catch {
        this.clients.delete(c);
      }
    }
  }

  /** Run an operation job to completion inside the DO (called via waitUntil). */
  async runOperation(projectId: string, opId: string): Promise<void> {
    await service.runOperationJob(projectId, opId);
  }

  /** Run a Veo generation group to completion inside the DO. */
  async runGroup(groupId: string): Promise<void> {
    await service.runGroupJob(groupId);
  }
}
