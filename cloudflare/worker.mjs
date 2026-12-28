// Cloudflare Worker + Durable Object that runs StakeArena in a Container.
// One Durable Object instance ("main") owns one Container, so Socket.IO rooms and
// in-memory game state stay on one server.
import { DurableObject } from "cloudflare:workers";

const PORT = 8080;
// Keep the container warm for 30 minutes after the last request/connection ends.
const INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000;
const HEALTH_PATH = "/api/health";

export class StakeArenaContainer extends DurableObject {
  starting;

  constructor(ctx, env) {
    super(ctx, env);
    const container = ctx.container;
    if (container?.running) {
      // Restore the timeout after a Durable Object restart.
      void ctx.blockConcurrencyWhile(() =>
        container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS),
      );
    }
  }

  async fetch(request) {
    // Share startup and readiness checks between concurrent requests.
    this.starting ??= this.startAndWaitForPort().finally(() => {
      this.starting = undefined;
    });
    await this.starting;

    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";
    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");
    // getTcpPort().fetch() forwards both HTTP requests and WebSocket upgrades.
    return this.ctx.container.getTcpPort(PORT).fetch(forwarded);
  }

  async startAndWaitForPort() {
    const container = this.ctx.container;
    if (!container.running) {
      // Pass Worker vars and secrets (JWT_SECRET, CLIENT_URL, payment keys, ...) to the Container.
      const env = {};
      for (const [key, value] of Object.entries(this.env || {})) {
        if (typeof value === "string") env[key] = value;
      }
      container.start({
        image: container.images.base,
        instance: "basic",
        // The app calls Firebase and payment APIs, so it needs outbound Internet.
        enableInternet: true,
        env,
      });
    }
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);

    const port = container.getTcpPort(PORT);
    let lastError;
    for (let attempt = 0; attempt < 150; attempt++) {
      try {
        const response = await port.fetch(`http://container${HEALTH_PATH}`, {
          signal: AbortSignal.timeout(1000),
        });
        await response.body?.cancel();
        if (!response.ok) {
          throw new Error(`Health check returned ${response.status}`);
        }
        return;
      } catch (error) {
        lastError = error;
        await scheduler.wait(200);
      }
    }
    throw new Error(`Container did not become ready on port ${PORT}`, {
      cause: lastError,
    });
  }
}

export default {
  fetch(request, env) {
    return env.STAKARENA_CONTAINER.getByName("main").fetch(request);
  },
};
