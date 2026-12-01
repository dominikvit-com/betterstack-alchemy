/**
 * The data plane the mock serves next to the management APIs, so runtime
 * bindings can be tested offline end to end:
 *
 *   <mock>/ingest/<source key>/...         a Telemetry source's ingesting host
 *   <mock>/api/v1/heartbeat/<token>[...]   an Incidents heartbeat's URL
 *
 * A source the mock creates gets this `ingesting_host` (a URL `fromSource`
 * accepts as is) and a `token` the host checks; a heartbeat gets this `url`.
 * Behaviour follows `spec/manual/ingest.json` and `spec/manual/heartbeat.json`:
 * ingest answers 202 with an empty body (OTLP: 200 `{}`), a wrong or missing
 * token 403 `Unauthorized` (plain text, not 401), invalid JSON 406
 * `Couldn't parse JSON content.`, over 10 MiB 413 `payload reached size limit`,
 * `/metrics` on a source whose platform takes no metrics 403. Heartbeats
 * take no auth; an unknown token is a 404.
 */

export interface Ingested {
  readonly logs: unknown[];
  readonly metrics: unknown[];
  readonly otlp: {
    readonly logs: unknown[];
    readonly traces: unknown[];
    readonly metrics: unknown[];
  };
}

/**
 * An OTLP/HTTP protobuf request a source's `/v1/*` received, kept as sent:
 * its `Content-Type`, size and bytes (no protobuf decoder is available).
 * JSON requests are stored parsed instead.
 */
export interface OtlpProtobufRecord {
  readonly contentType: string;
  readonly size: number;
  readonly bytes: Uint8Array;
}

export interface HeartbeatPing {
  /** `success` (GET <url>), `fail` (GET <url>/fail) or `exit` (POST <url>/<exit code>). */
  readonly kind: "success" | "fail" | "exit";
  readonly exitCode: number | undefined;
  /** The raw body of a `POST <url>/<exit code>`, if any. */
  readonly output: string | undefined;
  readonly at: string;
}

export const emptyIngested = (): Ingested => ({
  logs: [],
  metrics: [],
  otlp: { logs: [], traces: [], metrics: [] },
});

export const MAX_INGEST_BYTES = 10 * 1024 * 1024;

/**
 * Whether a source platform takes metrics on `/metrics`. The docs only say
 * "the source doesn't allow metrics ingestion"; metrics-capable platforms
 * are the HTTP, Prometheus, OpenTelemetry and agent/collector ones.
 */
export const acceptsMetrics = (platform: unknown): boolean =>
  typeof platform !== "string" ||
  /http|prometheus|open_?telemetry|otel|vector|datadog|statsd|metric|collector|kubernetes|docker|fluent/i.test(
    platform,
  );

export const text = (status: number, body: string) =>
  new Response(body, { status, headers: { "content-type": "text/plain" } });
