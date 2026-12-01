import { Resource } from "alchemy/Resource";
import type * as Redacted from "effect/Redacted";
import { crud } from "../internal/crud.ts";
import type { TeamProp, ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link Otlp}. */
export interface OtlpProps
  extends
    Omit<Cloud.CreateOtlpRequest, "teamId" | "availabilityZone" | "name" | "headers">,
    TeamProp,
    ZoneProp {
  /**
   * The export's name, up to 255 characters, unique in the organization.
   * Defaults to a unique name generated from the stack, stage and logical id.
   * Changes in place.
   */
  name?: string;
  /**
   * The headers your receiver needs, such as `Authorization`, each value
   * `Redacted`: up to 16 headers, 8 KiB in total (`Content-Type`,
   * `Content-Encoding`, `User-Agent` and hop-by-hop headers aren't allowed).
   * Write-only: the API returns only the names (`headerNames`), so a change
   * is detected against the previous deploy's values, never the API. An
   * update replaces all headers. Changes in place. Leaving the prop out
   * keeps the headers the export has; `{}` removes them.
   */
  headers?: { readonly [header: string]: Redacted.Redacted<string> };
}

/** Attributes of {@link Otlp}: the export as the API returns it (header names only, never values). */
export interface OtlpAttributes extends Omit<Cloud.Otlp, "id">, ZoneAttribute {
  /** The export's ID. */
  id: string;
}

/** Props for {@link Otlp.lookup}: find an export this stack doesn't manage. */
export interface OtlpLookup {
  /** The export's ID. */
  id: string;
  /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type Otlp = Resource<
  "BetterStack.Cloud.Otlp",
  OtlpProps,
  OtlpAttributes,
  never,
  Providers,
  OtlpLookup
>;

/**
 * A Better Stack Cloud OTLP metrics export: every minute, it sends the
 * metrics of the team's servers in this zone to your OpenTelemetry (OTLP
 * over HTTP) receiver, at `endpoint` + `/v1/metrics`.
 *
 * Everything but `teamId` and `availabilityZone` changes in place: `name`,
 * `endpoint`, `headers`, `resourceTypes`, `status` (`active`/`paused`) and
 * `temporality` (`cumulative` by default; Prometheus-based backends refuse
 * `delta`). `headers` is write-only (secret values, `Redacted`): the API
 * answers only `headerNames`. A failing receiver shows in `lastError`, and
 * after 24 hours without a delivery the export pauses itself
 * (`pausedReason: "delivery_failed"`).
 *
 * **Ownership.** The API keeps no `metadata` for it, so the generated `name` (it ends
 * in the resource instance's random suffix) is what identifies an object this stack
 * created: a create interrupted before its state was saved is found by that name on
 * the next deploy. An explicitly named object can't be told apart from someone
 * else's (it is taken over only with `--adopt`), and `list` returns every object.
 *
 * @see https://betterstack.com/docs/cloud/integrations/observability/
 *
 * ### Exporting server metrics
 * **Example:** To an OTLP receiver with a bearer token
 * ```typescript
 * const otlp = yield* BetterStack.Cloud.Otlp("metrics", {
 *   endpoint: "https://otlp.example.com",
 *   resourceTypes: ["server"],
 *   headers: { Authorization: Redacted.make(`Bearer ${process.env.OTLP_TOKEN}`) },
 * });
 * ```
 *
 * **Example:** Paused, with delta temporality
 * ```typescript
 * yield* BetterStack.Cloud.Otlp("metrics-delta", {
 *   name: "metrics-delta",
 *   endpoint: "https://otlp.example.com",
 *   resourceTypes: ["server"],
 *   temporality: "delta",
 *   status: "paused",
 * });
 * ```
 *
 * ### Looking up an existing export
 * **Example:** Reference an export by id
 * ```typescript
 * const existing = BetterStack.Cloud.Otlp.lookup({ id: "42" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const Otlp = Resource<Otlp>("BetterStack.Cloud.Otlp");

export const OtlpProvider = () =>
  crud(Otlp, {
    ops: {
      create: Cloud.createOtlp,
      read: Cloud.getOtlp,
      update: Cloud.updateOtlp,
      delete: Cloud.deleteOtlp,
      list: Cloud.listOtlp,
    },
    key: (otlp) => ({ id: otlp.id }),
    // Ownership: no `metadata`; the generated name identifies it (see the Ownership note in the JSDoc).
    owner: "name",
    // The spec leaves the wire type of `id` open (`unknown`); attributes carry it as a string.
    toAttributes: (otlp) => ({ ...otlp, id: String(otlp.id) }),
    physicalName: { prop: "name" },
    // The name is unique in the organization: a replacement that keeps an explicit
    // name deletes the old export first.
    deleteFirst: (news, olds) => news.name !== undefined && news.name === olds.name,
    // A name is unique in the organization: an explicit one names the export to adopt.
    adoptBy: {
      match: (props) => (props.name === undefined ? undefined : (otlp) => otlp.name === props.name),
    },
    stables: ["id", "teamId", "availabilityZone", "createdAt"],
  });
