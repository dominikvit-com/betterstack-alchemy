// Adapted from @alchemy.run/axiom@2.0.0-beta.87 (Apache-2.0), src/OtelHeaders.ts; modified.
/**
 * OTLP/HTTP facts for a Better Stack source: where each signal goes and the
 * header that authorizes it.
 *
 * Unlike Axiom (one ingest token, a dataset header per request), Better
 * Stack routes OTLP by the token alone: a source's own token in
 * `Authorization: Bearer` decides which source the data lands in, and one
 * source (platform `open_telemetry`) takes traces, logs and metrics. So
 * there is no routing header, only the bearer.
 *
 * @see https://betterstack.com/docs/logs/open-telemetry/
 */
import * as Redacted from "effect/Redacted";
import { ingestEndpoint } from "../sdk/credentials.ts";

/** The OTLP signals Better Stack ingests over HTTP. */
export type OtlpSignal = "traces" | "logs" | "metrics";

/** `https://<ingestingHost>/v1/<signal>` (a URL `ingestingHost`, as a test stub has, is kept). */
export const otlpUrl = (ingestingHost: string, signal: OtlpSignal): string =>
  `${ingestEndpoint(ingestingHost)}/v1/${signal}`;

const reveal = (token: string | Redacted.Redacted<string>) =>
  Redacted.isRedacted(token) ? Redacted.value(token) : token;

/** `{ Authorization: Bearer <token> }`, the value kept `Redacted`. */
export const otlpHeaders = (
  token: string | Redacted.Redacted<string>,
): { readonly Authorization: Redacted.Redacted<string> } => ({
  Authorization: Redacted.make(`Bearer ${reveal(token)}`),
});

/**
 * The standard OpenTelemetry SDK variables for a source — for an exporter
 * that is not Effect's (the Node OpenTelemetry SDK, a Collector, Vector):
 * `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS`
 * (`Authorization=Bearer%20<token>`, the spec's URL-encoded form), the
 * headers value `Redacted`.
 */
export const otlpEnv = (source: {
  readonly token: string | Redacted.Redacted<string>;
  readonly ingestingHost: string;
}): {
  readonly OTEL_EXPORTER_OTLP_ENDPOINT: string;
  readonly OTEL_EXPORTER_OTLP_HEADERS: Redacted.Redacted<string>;
} => ({
  OTEL_EXPORTER_OTLP_ENDPOINT: ingestEndpoint(source.ingestingHost),
  OTEL_EXPORTER_OTLP_HEADERS: Redacted.make(
    `Authorization=${encodeURIComponent(`Bearer ${reveal(source.token)}`)}`,
  ),
});
