# Manual API descriptions: the data plane

Better Stack publishes OpenAPI documents for its management APIs (Incidents, Telemetry, Errors,
Cloud, and teams and account): pinned copies are in `spec/openapi/`, and this project's fixes to
them in `spec/patches/openapi/<api>/`. The data plane is in none of them. These two OpenAPI 3.1
documents describe it, in the same dialect; `scripts/sdk/convert.ts` turns each into a module of
`src/sdk/services/` (`scripts/sdk/apis.ts` lists them).

Maintained by hand (owner: the SDK), each operation citing its docs page in `x-source`.

| Document | Module | Auth | Sources |
| --- | --- | --- | --- |
| `ingest.json` | `services/ingest.ts` | the source's token (`IngestCredentials`), sent to the source's `ingesting_host` | [Ingesting logs](https://betterstack.com/docs/logs/ingesting-data/http/logs/), [Ingesting metrics](https://betterstack.com/docs/logs/ingesting-data/http/metrics/), [OpenTelemetry](https://betterstack.com/docs/logs/open-telemetry/), [Prometheus remote-write](https://betterstack.com/docs/logs/prometheus/) |
| `heartbeat.json` | `services/heartbeat.ts` | none: the call goes to the heartbeat's own secret `url` | [Cron and heartbeat monitor](https://betterstack.com/docs/uptime/cron-and-heartbeat-monitor/) |

Edit them directly, keeping `x-source` on every operation. What they leave out, on purpose:
MessagePack and NDJSON bodies (the API takes them; the SDK sends JSON arrays, the batch form),
gzip, OTLP protobuf and gRPC (use an OpenTelemetry exporter with the same endpoint and header),
Prometheus remote-write (protobuf + snappy; a Prometheus server sends it), and the Sentry
protocol for Errors (a Sentry SDK sends it to the application's DSN,
`https://$APPLICATION_TOKEN@$INGESTING_HOST/$APPLICATION_ID`).

## `source/`

| File | What it is | Written by |
| --- | --- | --- |
| `terraform-dump.json` | The Terraform provider's bindings and schemas, read by `scripts/spec/generate.ts` for the catalog | `scripts/spec/terraform-dump/` |
| `docs-urls.json` | The API reference page of each operation, for the catalog and the docs site | by hand |
