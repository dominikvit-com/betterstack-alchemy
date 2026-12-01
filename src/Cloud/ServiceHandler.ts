/**
 * The process entry of an async (no-Effect) `Cloud.Service`: serves a
 * module's `{ fetch(request, env) }` export with `node:http`, or does
 * nothing more for a plain Node program (importing the module already ran
 * it). The generated entry imports this module and the user's `main`,
 * nothing else; it pulls in no Effect runtime.
 *
 * Published source-only, like `Cloud/Bootstrap`.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";

/** The shape an async Service's `main` exports (by default as `default`). */
export interface FetchHandler<Env = Record<string, string | undefined>> {
  fetch(request: Request, env: Env): Response | Promise<Response>;
}

const isFetchHandler = (value: unknown): value is FetchHandler =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { fetch?: unknown }).fetch === "function";

const toRequest = (req: IncomingMessage, base: string): Request => {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(key, item);
  }
  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  return new Request(new URL(req.url ?? "/", base), {
    method,
    headers,
    body: hasBody ? (Readable.toWeb(req) as unknown as ReadableStream) : undefined,
    // Node's fetch needs `duplex` for a streamed request body.
    ...(hasBody ? { duplex: "half" } : {}),
  } as RequestInit);
};

const writeResponse = async (response: Response, res: ServerResponse) => {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => res.appendHeader(key, value));
  if (response.body === null) {
    res.end();
    return;
  }
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    res.write(chunk);
  }
  res.end();
};

/**
 * Serve `module[handler]` on `PORT` (default 3000) at `HOST` (default
 * `0.0.0.0`) when it is a `{ fetch }` handler. Resolves once listening.
 */
export const serveHandler = async (
  module: Record<string, unknown>,
  handler = "default",
): Promise<void> => {
  const exported = module[handler];
  if (!isFetchHandler(exported)) return;
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? "0.0.0.0";
  const base = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  const server = createServer((req, res) => {
    Promise.resolve()
      .then(() => exported.fetch(toRequest(req, base), process.env))
      .then((response) => writeResponse(response, res))
      .catch((error: unknown) => {
        console.error("request failed:", error);
        if (!res.headersSent) res.statusCode = 500;
        res.end();
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  console.log(`listening on ${base}`);
  drainOnSignal(server);
};

/**
 * Graceful stop, as for the Effect bootstrap: on SIGTERM/SIGINT stop
 * accepting, let in-flight requests finish, then exit 0. Bounded by
 * `ALCHEMY_SHUTDOWN_TIMEOUT_MS` (the unit sets it, default 30 s): open
 * connections are closed at 80% of it, the process exits 1 at 90%.
 */
const drainOnSignal = (server: Server) => {
  const raw = Number(process.env.ALCHEMY_SHUTDOWN_TIMEOUT_MS ?? 30_000);
  const timeoutMs = Number.isSafeInteger(raw) && raw > 0 ? raw : 30_000;
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    server.close(() => process.exit(0));
    // A finished response leaves its keep-alive connection open (Node's 5 s
    // idle timeout): close connections as soon as they go idle.
    server.closeIdleConnections();
    setInterval(() => server.closeIdleConnections(), 100).unref();
    setTimeout(() => server.closeAllConnections(), Math.floor(timeoutMs * 0.8)).unref();
    setTimeout(
      () => {
        console.error("shutdown deadline exceeded; exiting");
        process.exit(1);
      },
      Math.floor(timeoutMs * 0.9),
    ).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
};
