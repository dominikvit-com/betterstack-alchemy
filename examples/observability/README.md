# observability

Better Stack observability for `Cloud.Service`s with **Effect's own
OpenTelemetry**: the code is instrumented with Effect (named spans, span
attributes, structured logs, metrics) and ONE layer per Service,
`BetterStack.Telemetry.Export({ source })`, sends traces, logs and metrics
to a Better Stack source. Error tracking, a heartbeat and an uptime monitor
complete the picture; every credential reaches a Service through a binding.

| File | What it shows |
| --- | --- |
| `src/shared.ts` | `Box` (server + firewall), and the watchers: `Otel` (an OpenTelemetry source), `Errors` (an error-tracking application), `JobDone` (a heartbeat) |
| `src/orders.ts` | the instrumented domain code: `Effect.fn("orders.place")` spans, `Effect.annotateCurrentSpan`, `Effect.logInfo` + `Effect.annotateLogs`, `Metric.counter` / `Metric.histogram` |
| `src/api.ts` | `Api`: the orders API, `Telemetry.Export({ source: Otel })`, and `Errors.Dsn(Errors)` for a Sentry SDK |
| `src/worker.ts` | `Worker`: a job span + metric under `Incidents.heartbeatJob(JobDone)`, exported with the same layer |
| `alchemy.run.ts` | the stack, plus an `Incidents.Monitor` on the Api's `/health` |
| `deploy-traces.ts` | optional: the deploy's own spans into a source (`Telemetry.otlpLayerFromEnv`) |

## The shape

```ts
const placeOrder = Effect.fn("orders.place")(function* (orderId: string, valueEur: number) {
  yield* Effect.annotateCurrentSpan({ "order.id": orderId, "order.value_eur": valueEur });
  yield* Metric.update(ordersPlaced, 1);
  yield* Metric.update(orderValue, valueEur);
  yield* Effect.logInfo("order placed").pipe(Effect.annotateLogs({ orderId, valueEur }));
});

// on the Service's implementation:
Effect.provide(BetterStack.Telemetry.Export({ source: Otel, serviceName: "api" }))
```

The domain code never mentions Better Stack. On the wire (installed
`alchemy@2.0.0-beta.87` / `effect@4.1.7`): traces and logs go as OTLP/HTTP
JSON, metrics as OTLP/HTTP protobuf, to `https://<ingestingHost>/v1/*` with
`Authorization: Bearer <the source's token>`.

## What each host receives

| Binding | In the host's environment | Why that is the least |
| --- | --- | --- |
| `Telemetry.Export({ source: Otel })` | `ALCHEMY_OTEL_EXPORTERS` (secret: the source's `/v1/*` URLs and its bearer), `OTEL_SERVICE_NAME` | a source token can only write into its source |
| `Errors.Dsn(Errors)` | `SENTRY_DSN` (secret) | a DSN can only report events into its application |
| `heartbeatJob(JobDone)` | `BETTERSTACK_HEARTBEAT_JOBDONE_URL` (secret) | the URL can only ping its heartbeat |

No API token reaches either Service. Bindings that need one (incidents,
status reports, queries, releases) take it explicitly —
`BetterStack.apiTokenFromConfig("BETTERSTACK_INCIDENTS_TOKEN")` — and the
host receives it under that name; use a team-scoped token of that product.

## Lower-level bindings

`Telemetry.IngestLogs`, `Telemetry.IngestMetrics` and `Telemetry.ShipLogs`
send to a source's plain HTTP ingest instead of OTLP. Reach for them for
payloads that are not OpenTelemetry (an audit event with your own fields, a
Prometheus-style metric) or on a host where the export layer is not
available. `ShipLogs` and `Export` do not combine on one host with
`alchemy@2.0.0-beta.87` (the runtime merges their logger sets with
`Layer.mergeAll`, so the later one replaces the other's): pick one log path
per host.

## The recipe (instead of a one-call `observe(service)`)

There is no `BetterStack.observe(service, …)` helper: wiring a Service is
one layer for its telemetry plus one `yield*` per other capability, and the
resources stay ordinary module-scope declarations you can share, look up or
protect.

1. Declare the watchers at module scope (`src/shared.ts`).
2. Instrument the code with Effect: `Effect.fn("…")`, `Effect.annotateCurrentSpan`,
   `Effect.log*` + `Effect.annotateLogs`, `Metric`.
3. Provide `BetterStack.Telemetry.Export({ source })` on each Service's
   implementation, with the other bindings' layers (`DsnLive`,
   `SendHeartbeatHttp` + `ReportHeartbeatHttp`).
4. In a `ServerHost.run` loop, wrap binding calls with
   `yield* BetterStack.withHostRuntime`.
5. Put an `Incidents.Monitor` on the Service's `url` in the stack.

## Deploy

From the repository root:

```sh
bun install
BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
  bunx alchemy deploy examples/observability/alchemy.run.ts
```

The deploying token must reach the Cloud, Telemetry, Errors and Uptime APIs.
The server is billed (an `AM1`, monthly term). `bunx alchemy destroy …`
removes everything.
