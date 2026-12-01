/**
 * A tiny local Better Stack stub for the SDK tests: Bun.serve on an
 * ephemeral port, answering with the documented JSON:API envelope and error
 * bodies, and recording every request it gets.
 */
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { fromApiToken } from "../../src/sdk/credentials.ts";

export interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly query: Record<string, string>;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  /** The body as sent, before JSON parsing. */
  readonly text: string;
  /** The request URL as received, query string included. */
  readonly url: string;
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

export type Handler = (request: Recorded) => Response | undefined;

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/** A JSON:API resource document, as Better Stack answers one. */
export const resource = (type: string, id: string, attributes: Record<string, unknown>) => ({
  id,
  type,
  attributes,
});

/**
 * Start a stub for the test's scope. `handle` returns the response, or
 * `undefined` for a 500 that fails the test loudly.
 */
export const stub = (handle: Handler) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const requests: Recorded[] = [];
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (req) => {
          const url = new URL(req.url);
          const text = await req.text();
          const recorded: Recorded = {
            method: req.method,
            path: url.pathname,
            query: Object.fromEntries(url.searchParams),
            headers: Object.fromEntries(req.headers),
            body: text === "" ? undefined : parseJson(text),
            text,
            url: req.url,
          };
          requests.push(recorded);
          return (
            handle(recorded) ??
            json(500, { errors: `stub: no handler for ${req.method} ${url.pathname}` })
          );
        },
      });
      return { server, requests, url: `http://127.0.0.1:${server.port}` };
    }),
    ({ server }) => Effect.promise(() => server.stop(true)),
  );

/** The SDK's layer, pointed at the stub for every API. */
export const sdkLayer = (url: string, options: { readonly teamId?: string } = {}) =>
  Layer.mergeAll(
    FetchHttpClient.layer,
    fromApiToken({
      apiToken: Redacted.make("test-token"),
      teamId: options.teamId,
      endpoints: { incidents: url, telemetry: url, errors: url, account: url },
    }),
  );
