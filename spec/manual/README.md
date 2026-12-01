# Manual API descriptions

OpenAPI 3.1 documents for the Better Stack APIs that publish no OpenAPI of their own, in the
same dialect as `spec/openapi/*.json` (`x-response-envelope`, `x-source`, `verb_resource`
operationIds). `scripts/sdk/convert.ts` turns each into a module of `src/sdk/services/`
(`scripts/sdk/apis.ts` lists them); fixes to a generated document go in
`spec/patches/openapi/<api>/`, never into the document.

## Generated: do not edit by hand

| Document | Module | Written by | Sources |
| --- | --- | --- | --- |
| `cloud.json` | `services/cloud.ts` | `scripts/spec/generate.ts` | Better Stack's Terraform provider and the Cloud API reference; see the document's `x-source` |
| `account.json` | `services/account.ts` | `scripts/spec/generate.ts` | Terraform provider and the API reference; see `x-source` |

Regenerate them with that script; change the script or its inputs, not the JSON.

The generator reads Better Stack's API reference pages from `spec/manual/source/docs/`. Those
pages are Better Stack's copyrighted documentation and are not in this repository: fetch them
first with `bun scripts/spec/fetch-docs.ts`, which also checks them against the tracked
`manifest.json` (URLs and hashes).

## Hand-written: the data plane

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
