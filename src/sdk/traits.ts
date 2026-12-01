/**
 * Better Stack SDK trait surface -- hand-written.
 *
 * Re-exports core's protocol traits (so generated operations import
 * everything from one place) and adds {@link ResponseEnvelope}, the one
 * Better Stack trait: the `x-response-envelope` of an operation, stamped on
 * its input schema by the generator and read by `protocol.ts`.
 */
import { makeAnnotation } from "@distilled.cloud/core/trait";

export {
  Body,
  Header,
  Query,
  Label,
  Http,
  ResponseCode,
  HttpBody,
  FormDataFile,
  KeyDictionary,
  UnionCases,
  StringEncoded,
  IdempotencyToken,
  applyErrorMatchers,
  getErrorMatchers,
  type HttpTrait,
  type ErrorMatcher,
  bodySymbol,
  headerSymbol,
  querySymbol,
  labelSymbol,
  httpSymbol,
  responseCodeSymbol,
  httpBodySymbol,
  formDataFileSymbol,
  keyDictionarySymbol,
  unionCasesSymbol,
  errorMatchersSymbol,
} from "@distilled.cloud/core/trait";

export {
  SensitiveValue,
  RawResponse,
  RawResponseRoot,
  sensitiveValueSymbol,
  rawResponseSymbol,
  rawResponseRootSymbol,
} from "@distilled.cloud/core/protocol-rest";

/**
 * Where an operation's 2xx body keeps its result (wire names).
 *
 * - `item`: the result is the resource at `path` (`["data"]`); the operation
 *   returns that resource flattened.
 * - `list`: the array at `path` holds the resources; each is flattened in
 *   place and the rest of the body (`pagination`) is kept.
 *
 * Flattening a resource lifts the object at `attributes` (relative to the
 * resource, `["attributes"]`) to the top and puts the value at `id` beside
 * it: `{ id, type, attributes: { name } }` becomes `{ id, name }`. JSON:API
 * `relationships` are kept as a member. `attributes: []` means the resource
 * is already flat.
 */
export interface ResponseEnvelopeTrait {
  readonly kind: "item" | "list";
  readonly path: readonly string[];
  readonly attributes: readonly string[];
  readonly id?: readonly string[] | undefined;
}

export const responseEnvelopeSymbol = /*@__PURE__*/ Symbol.for(
  "betterstack-alchemy/response-envelope",
);

/** Stamp an operation's response envelope on its input schema. */
export const ResponseEnvelope = (envelope: ResponseEnvelopeTrait) =>
  makeAnnotation(responseEnvelopeSymbol, envelope);
