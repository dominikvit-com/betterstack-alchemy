/**
 * The Better Stack APIs the SDK is generated from, one service module each.
 *
 * `spec` is relative to the repo root. The management APIs authenticate with
 * the API token (`Credentials`); `ingest` with a source's token
 * (`IngestCredentials`), `heartbeat` with nothing but the heartbeat's URL. A spec file that does not exist yet
 * (the hand-maintained Cloud and Account descriptions in `spec/manual/`) is
 * skipped by convert, so adding the file is all it takes to generate its
 * module: no code change.
 */
export interface ApiEntry {
  /** Module name: `src/sdk/services/<name>.ts`, and the `Endpoints` key its base URL comes from. */
  readonly name:
    | "incidents"
    | "telemetry"
    | "errors"
    | "cloud"
    | "account"
    | "ingest"
    | "heartbeat";
  /** OpenAPI 3.1 document, relative to the repo root. */
  readonly spec: string;
  /** Smithy service shape name, and the prefix of the protocol const (`IncidentsProtocol`). */
  readonly serviceName: string;
}

export const APIS: readonly ApiEntry[] = [
  { name: "incidents", spec: "spec/openapi/incidents.json", serviceName: "Incidents" },
  { name: "telemetry", spec: "spec/openapi/telemetry.json", serviceName: "Telemetry" },
  { name: "errors", spec: "spec/openapi/errors.json", serviceName: "Errors" },
  { name: "cloud", spec: "spec/manual/cloud.json", serviceName: "Cloud" },
  { name: "account", spec: "spec/manual/account.json", serviceName: "Account" },
  // The data plane: hand-written manual specs (see spec/manual/README.md).
  { name: "ingest", spec: "spec/manual/ingest.json", serviceName: "Ingest" },
  { name: "heartbeat", spec: "spec/manual/heartbeat.json", serviceName: "Heartbeat" },
];

/** Smithy namespace of every converted model. */
export const NAMESPACE = "com.betterstack";

/**
 * Operation trait carrying the operation's `x-response-envelope`, as the
 * protocol reads it at run time (see `src/sdk/traits.ts` `ResponseEnvelope`).
 */
export const RESPONSE_ENVELOPE_TRAIT = "com.betterstack#responseEnvelope";
