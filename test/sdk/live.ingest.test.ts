/**
 * Live smoke test of the ingest data plane, against a THROWAWAY source only.
 *
 * Skipped unless `BETTERSTACK_TEST_MODE=live` and both
 * `BETTERSTACK_TEST_INGEST_SOURCE_TOKEN` and `BETTERSTACK_TEST_INGEST_HOST`
 * are set. A resource test that creates its own source passes them in; never
 * point it at a source that is not the test's own (the test team's existing
 * source belongs to the owner).
 *
 * What it sends, and nothing else:
 *   1. `POST https://$HOST/` with `Authorization: Bearer $TOKEN`,
 *      `Content-Type: application/json` and the body
 *      `[{"message":"alchemy-test ingest smoke","dt":<now ms>,"alchemy_test":true}]`
 *      -> expects success (202).
 *   2. `POST https://$HOST/v1/logs` with the same token and one OTLP/JSON log
 *      record (`service.name = alchemy-test`, body `alchemy-test otlp smoke`)
 *      -> expects success (200).
 *   3. `POST https://$HOST/` with a wrong token (`alchemy-test-invalid-token`)
 *      and one event -> expects the typed `Forbidden` (403), which writes nothing.
 * Metrics are not sent: only a Prometheus source takes them, and the source
 * under test may be any platform.
 */
import { expect, it } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { fromSource } from "../../src/sdk/credentials.ts";
import * as Retry from "../../src/sdk/retry.ts";
import * as Ingest from "../../src/sdk/services/ingest.ts";

const token = process.env.BETTERSTACK_TEST_INGEST_SOURCE_TOKEN;
const host = process.env.BETTERSTACK_TEST_INGEST_HOST;
const enabled =
  process.env.BETTERSTACK_TEST_MODE === "live" &&
  token !== undefined &&
  token !== "" &&
  host !== undefined &&
  host !== "";

const layer = (sourceToken: string) =>
  Layer.mergeAll(
    FetchHttpClient.layer,
    fromSource({ token: Redacted.make(sourceToken), ingestingHost: host ?? "" }),
  );

const bounded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Retry.none, Effect.timeout("30 seconds"));

it.live.skipIf(!enabled)(
  "sends one log event and one OTLP log record to a throwaway source",
  () =>
    Effect.gen(function* () {
      yield* bounded(
        Ingest.ingestLogs({
          events: [{ message: "alchemy-test ingest smoke", dt: Date.now(), alchemy_test: true }],
        }),
      ).pipe(Effect.provide(layer(token ?? "")));

      const response = yield* bounded(
        Ingest.exportOtlpLogs({
          resourceLogs: [
            {
              resource: {
                attributes: [{ key: "service.name", value: { stringValue: "alchemy-test" } }],
              },
              scopeLogs: [
                {
                  logRecords: [
                    {
                      timeUnixNano: `${Date.now()}000000`,
                      body: { stringValue: "alchemy-test otlp smoke" },
                    },
                  ],
                },
              ],
            },
          ],
        }),
      ).pipe(Effect.provide(layer(token ?? "")));
      expect(typeof response).toEqual("object");

      const refused = yield* Effect.exit(
        bounded(Ingest.ingestLogs({ events: [{ message: "alchemy-test invalid token" }] })).pipe(
          Effect.provide(layer("alchemy-test-invalid-token")),
        ),
      );
      const tag = Exit.isFailure(refused)
        ? (refused.cause.reasons.find((r) => r._tag === "Fail") as any)?.error?._tag
        : "success";
      expect(tag).toEqual("Forbidden");
    }),
  { tags: ["live", "sdk", "provider:betterstack:telemetry"], timeout: 120_000 },
);
