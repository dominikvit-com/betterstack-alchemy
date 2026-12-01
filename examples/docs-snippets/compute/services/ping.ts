// file: src/ping.ts
import type { PingEnv } from "./ping-service.ts";

export default {
  async fetch(request: Request, env: PingEnv) {
    if (new URL(request.url).pathname === "/health") return new Response("ok");
    return new Response(env.GREETING);
  },
};
