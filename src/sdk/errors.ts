/**
 * Better Stack errors -- hand-written.
 *
 * Every failed response becomes a typed, tagged error, picked by status:
 *
 * | status | tag | retried by `Retry.transient` |
 * | --- | --- | --- |
 * | 400 | `BadRequest` | no |
 * | 401 | `Unauthorized` | no |
 * | 403 | `Forbidden` | no |
 * | 404 | `NotFound` | no |
 * | 409 | `Conflict` | no |
 * | 422 | `UnprocessableEntity` | no |
 * | 423 | `Locked` | yes |
 * | 429 | `TooManyRequests` | yes (throttling) |
 * | 500, 502, 503, 504, other 5xx | `InternalServerError`, `BadGateway`, `ServiceUnavailable`, `GatewayTimeout` | yes |
 * | any other status | `UnknownBetterStackError` | no |
 *
 * The statuses an operation documents (403, 404, 409, 422, ...) are classes
 * of the generated service module with the same `_tag` as the classes here,
 * so `Effect.catchTag("NotFound", ...)` works against either. Their `body` is
 * typed with the API's error document (`IncidentsError` / `TelemetryError`:
 * `errors`, `invalidAttributes`, `requiredAttributes`, `allowedValues`,
 * `unauthorizedAttributes`), mapped to camelCase. `message` is the API's
 * human-readable `errors` text.
 */
export {
  BadGateway,
  BadRequest,
  Conflict,
  ConfigError,
  Forbidden,
  GatewayTimeout,
  InternalServerError,
  Locked,
  NotFound,
  ServiceUnavailable,
  TooManyRequests,
  Unauthorized,
  UnprocessableEntity,
  HTTP_STATUS_MAP,
  DEFAULT_ERRORS,
  API_ERRORS,
  InvalidInput,
  SdkError,
} from "@distilled.cloud/core/errors";
export type { DefaultErrors } from "@distilled.cloud/core/errors";

import * as Category from "@distilled.cloud/core/category";
import { API_ERRORS, UnknownErrorFields } from "@distilled.cloud/core/errors";
import * as Schema from "@distilled.cloud/core/schema-lite-typed";
import { applyErrorMatchers } from "@distilled.cloud/core/trait";

/** A failure nothing else matched (a non-5xx status no class stands for). */
export class UnknownBetterStackError
  extends /*@__PURE__*/ Schema.TaggedError<UnknownBetterStackError>()(
    "UnknownBetterStackError",
    UnknownErrorFields,
  ) {}

/**
 * A 2xx body the SDK could not read: not JSON for an output with secrets, or
 * (under `ResponseValidation.strict` / `.additionalProperties`) not the
 * documented shape. `body` is `"[REDACTED]"` when the output holds secrets.
 */
export class BetterStackParseError
  extends /*@__PURE__*/ Schema.TaggedError<BetterStackParseError>()("BetterStackParseError", {
    body: Schema.Unknown,
    cause: Schema.Unknown,
  }).pipe(Category.withParseError) {}

/**
 * The errors declared on every Better Stack service: any operation can
 * return them, and every generated operation lists them as its
 * `serviceErrors`. Core's status classes (401, 403, 404, 409, 422, 429, 5xx).
 */
export const BetterStackServiceErrors = API_ERRORS;
export type BetterStackServiceError = InstanceType<(typeof BetterStackServiceErrors)[number]>;

// ---------------------------------------------------------------------------
// Ingest (data plane): the statuses the ingest endpoints document that core
// has no class for. Their bodies are plain text (`Quota exceeded`,
// `Couldn't parse JSON content.`, `payload reached size limit`), which
// becomes `message`. https://betterstack.com/docs/logs/ingesting-data/http/logs/
// ---------------------------------------------------------------------------

/** 402: the free plan quota or the spending limit has been reached. Not retried. */
export class QuotaExceeded
  extends /*@__PURE__*/ applyErrorMatchers(
    /*@__PURE__*/ Schema.TaggedError<QuotaExceeded>()("QuotaExceeded", {
      message: Schema.String,
    }).pipe(Category.withQuotaError),
    [{ status: 402 }],
  ) {}

/** 406: the body is not valid JSON (or MessagePack). */
export class NotAcceptable
  extends /*@__PURE__*/ applyErrorMatchers(
    /*@__PURE__*/ Schema.TaggedError<NotAcceptable>()("NotAcceptable", {
      message: Schema.String,
    }).pipe(Category.withBadRequestError),
    [{ status: 406 }],
  ) {}

/** 413: the request is over 10 MiB. Split the batch. */
export class PayloadTooLarge
  extends /*@__PURE__*/ applyErrorMatchers(
    /*@__PURE__*/ Schema.TaggedError<PayloadTooLarge>()("PayloadTooLarge", {
      message: Schema.String,
    }).pipe(Category.withBadRequestError),
    [{ status: 413 }],
  ) {}

/**
 * The errors declared on the ingest service: core's status classes plus the
 * three statuses above. An invalid source token is a 403 (`Forbidden`), not a
 * 401; 429 and 5xx are retried by `Retry.transient` and the default policy.
 */
export const IngestServiceErrors = [
  ...API_ERRORS,
  QuotaExceeded,
  NotAcceptable,
  PayloadTooLarge,
] as const;
export type IngestServiceError = InstanceType<(typeof IngestServiceErrors)[number]>;
