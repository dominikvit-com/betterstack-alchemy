import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { crud } from "../internal/crud.ts";
import type { TeamProp, ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import { waitFor } from "../internal/wait.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link ReservedIp}. */
export interface ReservedIpProps
  extends Omit<Cloud.CreateReservedIpRequest, "teamId" | "availabilityZone">, TeamProp, ZoneProp {
  /**
   * The server to assign the address to (like Hetzner's floating IP
   * assignment), or `null` to unassign it. Assigning and unassigning are
   * their own API actions, run in place; the address moves between servers
   * without being replaced. Leave it out to not manage the assignment here
   * (e.g. when the server's own `reservedIpIds` assigns it): assign either
   * here or on the server, not both.
   */
  serverId?: string | null;
}

/** Attributes of {@link ReservedIp}. */
export interface ReservedIpAttributes extends Omit<Cloud.ReservedIp, "id">, ZoneAttribute {
  /** The reserved IP's ID, a UUID. */
  id: string;
}

/** Props for {@link ReservedIp.lookup}: find a reserved IP this stack doesn't manage, by id, name or address. */
export type ReservedIpLookup = (
  | {
      /** The reserved IP's ID. */
      id: string;
    }
  | {
      /** The reserved IP's name (unique in the organization). */
      name: string;
    }
  | {
      /** The address itself, such as `203.0.113.7`. */
      ip: string;
    }
) & {
  /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
  availabilityZone?: string;
};

export type ReservedIp = Resource<
  "BetterStack.Cloud.ReservedIp",
  ReservedIpProps,
  ReservedIpAttributes,
  never,
  Providers,
  ReservedIpLookup
>;

/**
 * A Better Stack Cloud reserved IP: a public IPv4 or IPv6 address that
 * belongs to the team rather than to a server (Hetzner's floating/primary
 * IP). Assign it to a server and move it to another one; it stays when the
 * server is deleted. The server's firewall filters it like its other public
 * addresses, but outbound connections still leave from the server's boot
 * address.
 *
 * **Billing:** an IPv4 address costs $3/month (IPv6 addresses are free, per
 * the pricing page), billed by its `term` (`monthly`, the default, or
 * `annual`) whether it is assigned or not, and it counts toward the public
 * IP quota. `term` changes in place and applies at once. Deleting it
 * releases the address for good: you can't get it back.
 *
 * `name`, `ptrRecord` (reverse DNS), `term`, `metadata` and `serverId`
 * change in place; removing `name` or `ptrRecord` from the config clears
 * it, removing `metadata` keeps the tags (set `metadata: {}` to clear
 * them). `type`, `teamId` and `availabilityZone` replace the reserved IP —
 * a new address. The name is unique in the organization, so a replacement
 * that keeps an explicit name deletes the old address first.
 *
 * Before delete the address is unassigned from its server. While a server
 * that held it is still being deleted, the API refuses the delete with
 * `ReservationInUse`; the delete retries for up to 5 minutes until the
 * reservation clears.
 *
 * @see https://betterstack.com/docs/cloud/networks/reserved-ips/
 * **Ownership.** Every object the stack creates carries an `alchemy` entry in its
 * `metadata` (`<stack>/<stage>/<resource id>#<instance>`), added on every write and left out of
 * the attributes and of diffs; your own keys are untouched (it takes one of the 10
 * slots). A deploy that lost track of an object it created (a create that failed or
 * was interrupted after the API accepted it) finds it by that marker and converges
 * it instead of creating another; `list` (and so `alchemy nuke`) returns only
 * Alchemy-created objects; an object that matches but carries no marker of this
 * resource is taken over only with `--adopt`.
 *
 * @see https://betterstack.com/docs/cloud/pricing/
 *
 * ### Reserving an address
 * **Example:** An IPv4 address, billed monthly
 * ```typescript
 * const ip = yield* BetterStack.Cloud.ReservedIp("ingress", {
 *   type: "ipv4",
 * });
 * ```
 *
 * **Example:** Named, with reverse DNS and tags
 * ```typescript
 * yield* BetterStack.Cloud.ReservedIp("mail", {
 *   type: "ipv4",
 *   name: "mail",
 *   ptrRecord: "mail.example.com",
 *   metadata: { role: "mail" },
 * });
 * ```
 *
 * ### Assigning to a server
 * **Example:** Point the address at a server (move it by changing `serverId`)
 * ```typescript
 * yield* BetterStack.Cloud.ReservedIp("web-ip", {
 *   type: "ipv4",
 *   serverId: server.id,
 * });
 * ```
 *
 * ### Looking up an existing reserved IP
 * **Example:** Reference an address by its IP
 * ```typescript
 * const existing = BetterStack.Cloud.ReservedIp.lookup({ ip: "203.0.113.7" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const ReservedIp = Resource<ReservedIp>("BetterStack.Cloud.ReservedIp");

const unassign = (ip: ReservedIpAttributes) =>
  Cloud.unassignReservedIp({ id: ip.id, availabilityZone: ip.availabilityZone }).pipe(
    Effect.catchTag("NotFound", () => Effect.void),
  );

/** Assign the address to `serverId` (or unassign it for `null`) and wait until the API shows it. */
const assign = (ip: ReservedIpAttributes, serverId: string | null) =>
  Effect.gen(function* () {
    const read = Cloud.getReservedIp({ id: ip.id, availabilityZone: ip.availabilityZone });
    const current = (yield* read).serverId ?? null;
    if (current === serverId) return;
    if (current !== null) yield* unassign(ip);
    if (serverId !== null) {
      yield* Cloud.assignReservedIp({ id: ip.id, availabilityZone: ip.availabilityZone, serverId });
    }
    yield* waitFor(
      read,
      {
        until: (state) => (state?.serverId ?? null) === serverId,
        timeout: "2 minutes",
        interval: "2 seconds",
      },
      { resourceType: "BetterStack.Cloud.ReservedIp", phase: "serverId" },
    );
  });

/** Re-read once after a write so the attributes show the assignment the actions changed. */
const reread = { until: () => true, timeout: "30 seconds", interval: "1 second" } as const;

export const ReservedIpProvider = () =>
  crud(ReservedIp, {
    ops: {
      create: Cloud.createReservedIp,
      read: Cloud.getReservedIp,
      update: Cloud.updateReservedIp,
      delete: Cloud.deleteReservedIp,
      list: Cloud.listReservedIp,
    },
    key: (ip) => ({ id: ip.id }),
    // Ownership: an `alchemy` marker in `metadata` (see the Ownership note in the JSDoc).
    owner: { metadata: "metadata" },
    // The spec leaves the wire type of `id` open (`unknown`); attributes carry it as a string.
    toAttributes: (ip) => ({ ...ip, id: String(ip.id) }),
    // Catalog `nullableOnUpdateFields`: removed from the config = cleared.
    nullOnRemove: ["name", "ptrRecord"],
    // The name is unique in the organization: a replacement that keeps it frees it first.
    deleteFirst: (news, olds) =>
      news.name !== undefined && news.name !== null && news.name === olds.name,
    inPlace: {
      serverId: { set: (ip, serverId) => assign(ip, serverId as string | null) },
    },
    wait: { create: reread, update: reread },
    // The name is unique in the organization: an explicit one names the address to adopt.
    adoptBy: {
      match: (props) =>
        props.name === undefined
          ? undefined
          : (ip) => ip.name === props.name && ip.type === props.type,
    },
    // Unassign first: the API refuses to delete an address a server holds.
    beforeDelete: (ip) =>
      Cloud.getReservedIp({ id: ip.id, availabilityZone: ip.availabilityZone }).pipe(
        Effect.flatMap((live) => (live.serverId != null ? unassign(ip) : Effect.void)),
        Effect.catchTag("NotFound", () => Effect.void),
      ),
    // Catalog `deleteRetryCodes: [reservation_in_use]`: clears by itself once the
    // holding server is gone (Terraform waits up to 5 minutes).
    retryDelete: {
      while: (error) => error._tag === "ReservationInUse",
      timeout: "5 minutes",
      interval: "5 seconds",
    },
    lookup: {
      match: (lookup, ip) =>
        "id" in lookup
          ? String(ip.id) === lookup.id
          : "name" in lookup
            ? ip.name === lookup.name
            : ip.ip === lookup.ip,
    },
    stables: ["id", "teamId", "availabilityZone", "type", "ip", "gateway", "createdAt"],
  });
