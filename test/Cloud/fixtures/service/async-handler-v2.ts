/** The async Service fixture's handler: no Effect, only `Request`/`Response`. */
import type { PingEnv } from "./async-stack.ts";

export default {
  async fetch(request: Request, env: PingEnv) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response("ok");
    if (request.method === "POST") {
      return Response.json({ echo: await request.text(), greeting: env.GREETING });
    }
    return Response.json({ greeting: `v2 ${env.GREETING}`, count: env.COUNT, path: url.pathname });
  },
};
