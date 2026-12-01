/**
 * Better Stack protocols -- hand-written.
 *
 * One protocol per API (`IncidentsProtocol`, `TelemetryProtocol`,
 * `ErrorsProtocol`, `AccountProtocol`, `CloudProtocol`), each core's
 * `restProtocol` underneath:
 *
 *   request:  `Authorization: Bearer <apiToken>`; base URL from
 *             `Config.endpoints[<api>]`, resolved on the calling fiber per
 *             request. Bodies are flat JSON at the root, keys snake_case on
 *             the wire (the generated schemas own the camelCase <-> snake_case
 *             mapping). When the credentials name a team (`Config.teamId`),
 *             the operation takes a `team_id` query parameter and the caller
 *             did not pass `teamId`, the team is sent as `team_id`.
 *
 *   response: the operation's `x-response-envelope` (the generated
 *             `T.ResponseEnvelope` on its input) is unwrapped before key
 *             mapping, so a resource comes back flat as `{ id, ...attributes }`
 *             and a list as `{ data: [flat resources], pagination }`. Secrets
 *             (`x-sensitive`) come back `Redacted`. A failed response becomes
 *             the typed error for its status (see `errors.ts`), its message
 *             read from Better Stack's `errors` member.
 *
 * Cloud: the endpoint is a template (`https://{availability_zone}.betterstackcloud.com`).
 * Every Cloud operation's input has an optional `availabilityZone` (convert
 * adds it from the spec's server variable); the protocol puts the call's
 * zone, else the credentials' `availabilityZone`, into the host (checked to
 * be one DNS label) and never sends it as a member. A Cloud call with neither
 * fails with `InvalidInput`.
 */
import { InvalidInput } from "@distilled.cloud/core/errors";
import { setOwnKey } from "@distilled.cloud/core/plain-values";
import type { ErrorOf, Operation, Protocol, ProtocolOf } from "@distilled.cloud/core/protocol";
import type { DecodeArgs, EncodeArgs } from "@distilled.cloud/core/protocol";
import { getAnn, getProps, isHostLabel } from "@distilled.cloud/core/protocol-http";
import {
  restProtocolMethods,
  type RestErrorEnvelope,
  unknownErrorProps,
} from "@distilled.cloud/core/protocol-rest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Redacted from "effect/Redacted";
import type * as AST from "effect/SchemaAST";
import {
  Credentials,
  IngestCredentials,
  type Config,
  type Endpoints,
  type IngestConfig,
} from "./credentials.ts";
import {
  BetterStackParseError,
  UnknownBetterStackError,
  type BetterStackServiceError,
  type IngestServiceError,
} from "./errors.ts";
import { responseEnvelopeSymbol, type ResponseEnvelopeTrait } from "./traits.ts";

/** Context (requirements) shared by every generated Better Stack operation. */
export type BetterStackOpContext = Credentials | HttpClient.HttpClient;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Better Stack's `errors` member as one line: a string, a list, or messages by attribute. */
export const errorMessageOf = (errors: unknown): string | undefined => {
  if (typeof errors === "string") return errors;
  if (Array.isArray(errors)) {
    const parts = errors.map(errorMessageOf).filter((s): s is string => s !== undefined);
    return parts.length > 0 ? parts.join("; ") : undefined;
  }
  if (errors !== null && typeof errors === "object") {
    const parts = Object.entries(errors as Record<string, unknown>).flatMap(([key, value]) => {
      const text = errorMessageOf(value);
      return text === undefined ? [] : [key === "base" ? text : `${key}: ${text}`];
    });
    return parts.length > 0 ? parts.join("; ") : undefined;
  }
  return undefined;
};

const codeOf = (value: unknown): string | number | undefined =>
  typeof value === "string" || typeof value === "number" ? value : undefined;

/**
 * The message and code of a failed response: `{ errors }` (Incidents,
 * Telemetry, Errors, Account), `{ error: { message, code, details } }`
 * (Cloud), else the common `{ message | error, code }`.
 */
export const errorEnvelope = (body: unknown): RestErrorEnvelope | undefined => {
  if (body === null || typeof body !== "object") return undefined;
  const b = body as Record<string, unknown>;
  const nested =
    b.error !== null && typeof b.error === "object" && !Array.isArray(b.error)
      ? (b.error as Record<string, unknown>)
      : undefined;
  const message =
    errorMessageOf(b.errors) ??
    (typeof b.message === "string" ? b.message : undefined) ??
    (typeof nested?.message === "string" ? nested.message : undefined) ??
    errorMessageOf(b.error);
  // Cloud's `payment_required` says "Open this link to pay" and carries the
  // link in `error.first_purchase`, not in the message: without it the
  // message cannot be acted on.
  const purchase = firstPurchaseOf(nested?.first_purchase);
  return {
    code: codeOf(b.code) ?? codeOf(nested?.code),
    message: message !== undefined && purchase !== undefined ? `${message} ${purchase}` : message,
  };
};

/** `value` when it is an `http(s)` URL. */
const linkOf = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const parsed = URL.parse(value);
  return parsed !== null && (parsed.protocol === "https:" || parsed.protocol === "http:")
    ? value
    : undefined;
};

/**
 * The first-payment link of a Cloud `payment_required` error: the URL itself, or a URL
 * under a recognised key. Anything else is left out of the message (never dumped).
 */
const firstPurchaseOf = (value: unknown): string | undefined => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return linkOf(value);
  const record = value as Record<string, unknown>;
  for (const key of ["url", "link", "checkout_url", "payment_url"]) {
    const link = linkOf(record[key]);
    if (link !== undefined) return link;
  }
  return undefined;
};

// ---------------------------------------------------------------------------
// Response envelope
// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const getIn = (value: unknown, path: readonly string[]): unknown => {
  let current = value;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
};

/** `{ id, type, attributes, relationships }` -> `{ id, ...attributes, relationships }`. */
const flattenResource = (resource: unknown, envelope: ResponseEnvelopeTrait): unknown => {
  if (envelope.attributes.length === 0 || !isRecord(resource)) return resource;
  const attributes = getIn(resource, envelope.attributes);
  if (!isRecord(attributes)) return resource;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attributes)) setOwnKey(out, key, value);
  if (envelope.id !== undefined && envelope.id.length > 0) {
    const id = getIn(resource, envelope.id);
    if (id !== undefined) setOwnKey(out, envelope.id[envelope.id.length - 1]!, id);
  }
  if (resource.relationships !== undefined && !("relationships" in out)) {
    out.relationships = resource.relationships;
  }
  return out;
};

/** Replace the value at `path` in a copy of `body`. */
const replaceIn = (body: unknown, path: readonly string[], value: unknown): unknown => {
  if (path.length === 0) return value;
  if (!isRecord(body)) return body;
  const [head, ...rest] = path;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(body)) setOwnKey(out, key, v);
  setOwnKey(out, head!, replaceIn(body[head!], rest, value));
  return out;
};

/** One JSON:API resource (`{ id?, type?, attributes: {...} }`) where a list was expected. */
const isSingleResource = (found: unknown, envelope: ResponseEnvelopeTrait): boolean =>
  isRecord(found) && envelope.attributes.length > 0 && isRecord(getIn(found, envelope.attributes));

/**
 * Unwrap a 2xx body by the operation's envelope. A body that does not have
 * the documented shape (an empty 204, an error-free oddity) is returned as
 * the wire sent it: strict response validation reports it, lenient mode
 * passes it through.
 */
export const unwrapEnvelope =
  (envelope: ResponseEnvelopeTrait) =>
  (body: unknown): unknown => {
    const found = getIn(body, envelope.path);
    if (envelope.kind === "list") {
      // A list filtered down to one match can answer a single resource
      // document (`GET /api/v3/team-members?email=...` answers
      // `{ data: { id, type, attributes } }`): read it as a one-item list.
      if (isSingleResource(found, envelope)) {
        return replaceIn(body, envelope.path, [flattenResource(found, envelope)]);
      }
      if (!Array.isArray(found)) return body;
      return replaceIn(
        body,
        envelope.path,
        found.map((resource) => flattenResource(resource, envelope)),
      );
    }
    if (found === undefined) return body;
    return flattenResource(found, envelope);
  };

const envelopeOf = (inputAst: AST.AST | undefined): ResponseEnvelopeTrait | undefined =>
  inputAst === undefined
    ? undefined
    : (getAnn(inputAst, responseEnvelopeSymbol) as ResponseEnvelopeTrait | undefined);

// ---------------------------------------------------------------------------
// Team selection
// ---------------------------------------------------------------------------

/** Input member names per input schema, read once. */
const memberNames = new WeakMap<AST.AST, ReadonlySet<string>>();
const membersOf = (inputAst: AST.AST): ReadonlySet<string> => {
  let names = memberNames.get(inputAst);
  if (names === undefined) {
    names = new Set(getProps(inputAst).map((prop) => String(prop.name)));
    memberNames.set(inputAst, names);
  }
  return names;
};

/**
 * The input with the credentials' team as `teamId`, when the operation takes
 * one and the caller did not choose a team.
 */
export const withTeam = (config: Config, inputAst: AST.AST, input: unknown): unknown => {
  if (config.teamId === undefined || config.teamId === "") return input;
  if (!membersOf(inputAst).has("teamId")) return input;
  const record = (input ?? {}) as Record<string, unknown>;
  if (record.teamId !== undefined) return input;
  return { ...record, teamId: config.teamId };
};

// ---------------------------------------------------------------------------
// Protocols
// ---------------------------------------------------------------------------

/** The input member carrying a Cloud operation's availability zone. */
export const AVAILABILITY_ZONE_MEMBER = "availabilityZone";
const AVAILABILITY_ZONE_PLACEHOLDER = "{availability_zone}";

const restFor = (
  baseUrl: (config: Config) => string,
  envelope: ResponseEnvelopeTrait | undefined,
) =>
  restProtocolMethods({
    credentials: Credentials,
    baseUrl,
    headers: (config: Config) => ({
      Authorization: `Bearer ${Redacted.value(config.apiToken)}`,
      Accept: "application/json",
    }),
    errorEnvelope,
    ...(envelope === undefined ? {} : { transformResponse: unwrapEnvelope(envelope) }),
    unknownError: (info) => new UnknownBetterStackError(unknownErrorProps(info)),
    parseError: ({ body, cause }) => new BetterStackParseError({ body, cause }),
  });

type RestMethods = ReturnType<typeof restFor>;

/**
 * A typed error an operation declares carries `code`, which core fills from
 * the body's numeric error code, or `0` when the body has none -- and Better
 * Stack's bodies never have one. Put the HTTP status there instead, so a 422
 * reads `code: 422` rather than `0`. Errors without a `code` field (core's
 * status classes) and errors with a real code are left as they are.
 */
export const withStatusCode = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | HttpClient.HttpClient> =>
  Effect.suspend(() => {
    let status: number | undefined;
    return effect.pipe(
      Effect.mapError((error) => statusCoded(error, status)),
      Effect.updateService(HttpClient.HttpClient, (client) =>
        HttpClient.tap(client, (response) =>
          Effect.sync(() => {
            status = response.status;
          }),
        ),
      ),
    );
  });

const statusCoded = <E>(error: E, status: number | undefined): E => {
  if (status === undefined || status < 400) return error;
  if (error === null || typeof error !== "object") return error;
  // Cast: `E` is an unconstrained error class; its own members are read generically.
  const record = error as unknown as Record<string, unknown>;
  if (record.code !== 0 || !Object.hasOwn(record, "code")) return error;
  const Class = (error as { constructor: new (props: Record<string, unknown>) => E }).constructor;
  const props: Record<string, unknown> = {};
  for (const key of Object.keys(record)) props[key] = record[key];
  // `message` lives on the Error, not as an own enumerable key.
  props.message = record.message;
  props.code = status;
  try {
    return new Class(props);
  } catch {
    // A class that refuses the props keeps the original error.
    return error;
  }
};

/**
 * The protocol of one API. `hostFor` picks the base URL from the
 * credentials and the (team-resolved) input; it fails for an input that
 * cannot address a host.
 */
const makeProtocol = (
  baseUrlFor: (config: Config, input: Record<string, unknown>) => string | InvalidInput,
  consumes: ReadonlyArray<string>,
) => {
  /** One REST protocol per (base URL, envelope): built on first use. */
  const cache = new Map<string, RestMethods>();
  const restOf = (baseUrl: string, envelope: ResponseEnvelopeTrait | undefined): RestMethods => {
    const key = `${baseUrl} ${envelope === undefined ? "" : JSON.stringify(envelope)}`;
    let rest = cache.get(key);
    if (rest === undefined) {
      rest = restFor(() => baseUrl, envelope);
      cache.set(key, rest);
    }
    return rest;
  };

  /** Team injection + host choice, then `f` on the REST protocol and the input it sends. */
  const prepare = <A, E, R>(
    inputAst: AST.AST,
    input: unknown,
    f: (rest: RestMethods, input: unknown) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | InvalidInput, R | Credentials> =>
    Effect.flatMap(Effect.flatten(Credentials), (config): Effect.Effect<A, E | InvalidInput, R> => {
      const teamed = withTeam(config, inputAst, input) as Record<string, unknown>;
      const baseUrl = baseUrlFor(config, teamed ?? {});
      if (typeof baseUrl !== "string") return Effect.fail(baseUrl);
      let sent: unknown = teamed;
      if (consumes.length > 0 && teamed !== undefined) {
        const copy: Record<string, unknown> = { ...teamed };
        for (const key of consumes) delete copy[key];
        sent = copy;
      }
      return f(restOf(baseUrl, envelopeOf(inputAst)), sent);
    });

  const methods = {
    encode: (args: EncodeArgs) =>
      prepare(args.inputAst, args.input, (rest, input) => rest.encode({ ...args, input })),
    decode: (args: DecodeArgs) =>
      // `decode` alone has no input to choose a host from; the envelope is
      // all it needs, and any REST protocol decodes the same way.
      restOf("", envelopeOf(args.config.input?.ast)).decode(args),
    call: (op: Operation, input: unknown) =>
      withStatusCode(prepare(op.inputAst, input, (rest, sent) => rest.call!(op, sent))),
  } satisfies Protocol<unknown, unknown>;
  return methods;
};

const fixedEndpoint = (api: Exclude<keyof Endpoints, "cloud">) => (config: Config) =>
  config.endpoints[api];

/** The Cloud host for an input: the endpoint template with its availability zone. */
const cloudEndpoint = (config: Config, input: Record<string, unknown>): string | InvalidInput => {
  const template = config.endpoints.cloud;
  if (!template.includes(AVAILABILITY_ZONE_PLACEHOLDER)) return template;
  // The call's zone wins over the credentials' default.
  const given = input[AVAILABILITY_ZONE_MEMBER];
  const zone = given === undefined || given === "" ? config.availabilityZone : given;
  if (typeof zone !== "string" || zone === "") {
    return new InvalidInput({
      member: AVAILABILITY_ZONE_MEMBER,
      message:
        "Better Stack Cloud operations need an availabilityZone: pass one, or set it on the credentials",
    });
  }
  if (!isHostLabel(zone)) {
    return new InvalidInput({
      member: AVAILABILITY_ZONE_MEMBER,
      message: `availabilityZone must be one DNS label, got ${JSON.stringify(zone)}`,
    });
  }
  return template.split(AVAILABILITY_ZONE_PLACEHOLDER).join(zone);
};

const incidents = /*@__PURE__*/ makeProtocol(fixedEndpoint("incidents"), []);
const telemetry = /*@__PURE__*/ makeProtocol(fixedEndpoint("telemetry"), []);
const errors = /*@__PURE__*/ makeProtocol(fixedEndpoint("errors"), []);
const account = /*@__PURE__*/ makeProtocol(fixedEndpoint("account"), []);
const cloud = /*@__PURE__*/ makeProtocol(cloudEndpoint, [AVAILABILITY_ZONE_MEMBER]);

export const IncidentsProtocol: ProtocolOf<typeof incidents> = incidents;
export const TelemetryProtocol: ProtocolOf<typeof telemetry> = telemetry;
export const ErrorsProtocol: ProtocolOf<typeof errors> = errors;
export const AccountProtocol: ProtocolOf<typeof account> = account;
export const CloudProtocol: ProtocolOf<typeof cloud> = cloud;

/**
 * What every generated Better Stack operation fails with besides its own
 * errors: the errors declared on the service and the errors the protocol
 * declares (the parse error, the unknown-error fallback, `InvalidInput`,
 * `SdkError`, transport errors). Nobody lists the protocol's: its type
 * carries them.
 */
export type BetterStackOpError = BetterStackServiceError | ErrorOf<typeof IncidentsProtocol>;

// ---------------------------------------------------------------------------
// Data plane
// ---------------------------------------------------------------------------

/**
 * The ingest protocol (`services/ingest.ts`): logs, metrics and OTLP sent to
 * a source's ingesting host with the source's token,
 * `Authorization: Bearer <source token>` (https://betterstack.com/docs/logs/ingesting-data/http/logs/).
 * No JSON:API envelope and no team; a success is `202` with an empty body
 * (OTLP: `200` with a JSON body). Failures are plain text (`Unauthorized`,
 * `Quota exceeded`, ...), which becomes the error's `message`; an invalid
 * token is a 403 (`Forbidden`).
 */
const ingest = /*@__PURE__*/ restProtocolMethods({
  credentials: IngestCredentials,
  baseUrl: (config: IngestConfig) => config.endpoint,
  headers: (config: IngestConfig) => ({
    Authorization: `Bearer ${Redacted.value(config.token)}`,
  }),
  errorEnvelope,
  unknownError: (info) => new UnknownBetterStackError(unknownErrorProps(info)),
  parseError: ({ body, cause }) => new BetterStackParseError({ body, cause }),
});

export const IngestProtocol: ProtocolOf<typeof ingest> = ingest;

/** Context (requirements) of every ingest operation. */
export type IngestOpContext = IngestCredentials | HttpClient.HttpClient;

/** What every ingest operation fails with besides its own errors. */
export type IngestOpError = IngestServiceError | ErrorOf<typeof IngestProtocol>;

/** The input member carrying a heartbeat's own URL. */
export const HEARTBEAT_URL_MEMBER = "url";

/** The heartbeat URL of an input: an `http(s)` URL, without a trailing slash. */
const heartbeatUrl = (input: Record<string, unknown>): string | InvalidInput => {
  const raw = input[HEARTBEAT_URL_MEMBER];
  const value = Redacted.isRedacted(raw) ? Redacted.value(raw as Redacted.Redacted<string>) : raw;
  const parsed = typeof value === "string" ? URL.parse(value) : null;
  if (parsed === null || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    // Never echo the value: it holds the heartbeat's secret token.
    return new InvalidInput({
      member: HEARTBEAT_URL_MEMBER,
      message: "url must be the heartbeat's URL (https://.../api/v1/heartbeat/<token>)",
    });
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
};

const heartbeatRest = (baseUrl: string) =>
  restProtocolMethods({
    credentials: Effect.succeed({}),
    baseUrl: () => baseUrl,
    headers: () => ({}),
    errorEnvelope,
    unknownError: (info) => new UnknownBetterStackError(unknownErrorProps(info)),
    parseError: ({ body, cause }) => new BetterStackParseError({ body, cause }),
  });

/**
 * The heartbeat protocol (`services/heartbeat.ts`): a request to the
 * heartbeat's own secret URL, which the input carries as `url` (a heartbeat's
 * `url` from the Incidents API) -- no credentials, no API token. The URL is
 * the base of the request and is never sent as a member; `send_heartbeat`
 * (path `/`) goes to the URL exactly, without a trailing slash.
 * https://betterstack.com/docs/uptime/cron-and-heartbeat-monitor/
 */
const heartbeatPrepare = <A, E, R>(
  input: unknown,
  f: (
    rest: ReturnType<typeof heartbeatRest>,
    sent: unknown,
    base: string,
  ) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | InvalidInput, R> => {
  const record = (input ?? {}) as Record<string, unknown>;
  const base = heartbeatUrl(record);
  if (typeof base !== "string") return Effect.fail(base);
  const { [HEARTBEAT_URL_MEMBER]: _url, ...sent } = record;
  return f(heartbeatRest(base), sent, base);
};

/**
 * The request as the heartbeat endpoint takes it: `<base>/` -> `<base>` (the
 * ping is the heartbeat URL itself), and a raw output body sent as
 * `text/plain` (it is the job's output) rather than core's
 * `application/octet-stream` for raw bodies.
 */
const heartbeatRequest = (base: string) => (request: HttpClientRequest.HttpClientRequest) => {
  const exact = request.url === `${base}/` ? HttpClientRequest.setUrl(request, base) : request;
  return exact.body._tag === "Uint8Array" || exact.body._tag === "Raw"
    ? HttpClientRequest.setHeader(exact, "content-type", "text/plain; charset=utf-8")
    : exact;
};

const exactUrl = (base: string) =>
  Effect.updateService(HttpClient.HttpClient, (client: HttpClient.HttpClient) =>
    HttpClient.mapRequest(client, heartbeatRequest(base)),
  );

/**
 * A failed heartbeat request without the heartbeat's URL path: the token in it is the
 * heartbeat's whole credential, and transport errors print the request URL (and keep it,
 * and the platform's own error, as their cause). The request keeps its method and origin,
 * the path becomes `/REDACTED`; the cause is dropped and the description scrubbed.
 * Failures with a response never get here (the REST layer turns statuses into typed errors).
 */
const withoutHeartbeatPath =
  (base: string) =>
  <E>(error: E): E | HttpClientError.HttpClientError => {
    if (!HttpClientError.isHttpClientError(error) || "response" in error.reason) return error;
    const reason = error.reason;
    const origin = URL.parse(base)?.origin ?? "";
    const props = {
      request: HttpClientRequest.setUrl(reason.request, `${origin}/REDACTED`),
      ...(reason.description !== undefined
        ? { description: reason.description.split(base).join(`${origin}/REDACTED`) }
        : {}),
    };
    const redacted =
      reason._tag === "EncodeError"
        ? new HttpClientError.EncodeError(props)
        : reason._tag === "InvalidUrlError"
          ? new HttpClientError.InvalidUrlError(props)
          : new HttpClientError.TransportError(props);
    return new HttpClientError.HttpClientError({ reason: redacted });
  };

const heartbeat = {
  encode: (args: EncodeArgs) =>
    heartbeatPrepare(args.input, (rest, input, base) =>
      Effect.map(rest.encode({ ...args, input }), heartbeatRequest(base)),
    ),
  decode: (args: DecodeArgs) => heartbeatRest("").decode(args),
  call: (op: Operation, input: unknown) =>
    heartbeatPrepare(input, (rest, sent, base) =>
      rest.call!(op, sent).pipe(exactUrl(base), Effect.mapError(withoutHeartbeatPath(base))),
    ),
} satisfies Protocol<unknown, unknown>;

export const HeartbeatProtocol: ProtocolOf<typeof heartbeat> = heartbeat;

/** Context (requirements) of every heartbeat operation: only an HTTP client. */
export type HeartbeatOpContext = HttpClient.HttpClient;

/** What every heartbeat operation fails with besides its own errors. */
export type HeartbeatOpError = BetterStackServiceError | ErrorOf<typeof HeartbeatProtocol>;
