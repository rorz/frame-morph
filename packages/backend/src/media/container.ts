/**
 * FfmpegContainer — the Durable-Object-backed Container running our ffmpeg HTTP
 * service (ffmpeg/server.mjs). The Worker talks to it over HTTP via the
 * `@cloudflare/containers` helper.
 */

import { Container } from "@cloudflare/containers";

export class FfmpegContainer extends Container {
  override defaultPort = 8080;
  // ffmpeg jobs are bursty; keep the instance warm a while between requests.
  override sleepAfter = "10m";
  // Needs outbound HTTP to call back to the Worker for R2 byte I/O.
  override enableInternet = true;
  override pingEndpoint = "/health";

  /**
   * RPC entry the Worker calls. Guarantees the container is up and its port is
   * listening before proxying, avoiding the cold-start "port not ready" /
   * "internal error" race on the first request.
   */
  async run(path: string, init: RequestInit): Promise<Response> {
    await this.startAndWaitForPorts();
    return this.containerFetch(new Request(`http://ffmpeg${path}`, init));
  }
}
