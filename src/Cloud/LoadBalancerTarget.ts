import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { crud } from "../internal/crud.ts";
import { same } from "../internal/fields.ts";
import { listWithParent, parentIdOf } from "../internal/ops.ts";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import { unpaged } from "../internal/unpaged.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** The tags a server must have to be a target, as string pairs. */
export type LoadBalancerTargetSelector = { readonly [key: string]: string };

/** Props of {@link LoadBalancerTarget}. Every prop is create-only: changing any replaces the target. */
export interface LoadBalancerTargetProps
  extends Omit<Cloud.CreateLoadBalancerTargetRequest, "availabilityZone" | "selector">, ZoneProp {
  /**
   * The tags a server must have to receive traffic, as string pairs (a
   * server must have every pair), for `type: "label_selector"`. Leave it out
   * for `type: "server"`. Changing it replaces the target.
   */
  selector?: LoadBalancerTargetSelector;
}

/** Attributes of {@link LoadBalancerTarget}. */
export interface LoadBalancerTargetAttributes
  extends Omit<Cloud.LoadBalancerTarget, "id" | "loadBalancerId" | "selector">, ZoneAttribute {
  /** The target's ID. */
  id: string;
  /** The load balancer the target belongs to. */
  loadBalancerId: string;
  /**
   * The label selector of a `label_selector` target, as an object; `null` or
   * absent for a `server` target. Should the API ever answer text that is
   * not a JSON object, that text is kept as is.
   */
  selector?: LoadBalancerTargetSelector | string | null | undefined;
}

/** Props for {@link LoadBalancerTarget.lookup}. */
export interface LoadBalancerTargetLookup {
  /** The load balancer the target belongs to. */
  loadBalancerId: string;
  /** The target's ID. */
  id: string;
  /** Zone the load balancer lives in. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type LoadBalancerTarget = Resource<
  "BetterStack.Cloud.LoadBalancerTarget",
  LoadBalancerTargetProps,
  LoadBalancerTargetAttributes,
  never,
  Providers,
  LoadBalancerTargetLookup
>;

/**
 * Parse a target selector. The load balancer's embedded `targets[]` carry it
 * as JSON text (`"{\"role\":\"web\"}"`), the target endpoints as an object;
 * both come back as an object. Text that is not a JSON object is kept as is.
 */
export const parseSelector = (
  selector: unknown,
): LoadBalancerTargetSelector | string | null | undefined => {
  if (selector === null || selector === undefined) return selector;
  if (typeof selector === "object") return selector as LoadBalancerTargetSelector;
  if (typeof selector !== "string" || selector === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(selector);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as LoadBalancerTargetSelector)
      : selector;
  } catch {
    return selector;
  }
};

/** The natural key of a target in its load balancer: one server once, or one selector. */
const sameTarget = (
  item: { readonly type?: unknown; readonly serverId?: unknown; readonly selector?: unknown },
  want: { readonly type?: unknown; readonly serverId?: unknown; readonly selector?: unknown },
) =>
  item.type === want.type &&
  (want.type === "server"
    ? String(item.serverId) === String(want.serverId)
    : same(parseSelector(item.selector), parseSelector(want.selector)));

/**
 * A target of a Better Stack Cloud {@link LoadBalancer}: one server, or every
 * server whose metadata matches a label selector. Each of the load
 * balancer's services sends traffic to every healthy target, on the
 * service's `destinationPort`.
 *
 * A target has no update: changing any prop (`type`, `serverId`,
 * `selector`, `usePrivateIp`, `loadBalancerId`) replaces it. A load balancer
 * can have each server as a target once, so a replacement that keeps the
 * same server (or the same selector) on the same load balancer deletes the
 * old target before creating the new one: traffic to that server pauses
 * for the moment in between. Targets are free; they go away with
 * their load balancer.
 *
 * `selector` is an object here, while the load balancer's own `targets`
 * attribute shows the same selector as JSON text on the wire; both
 * {@link LoadBalancer} and this resource parse it back into an object.
 *
 * **Ownership.** The API keeps no `metadata` for it and it has no generated name,
 * so nothing marks it as this stack's: `list` enumerates it under every parent, and a
 * create interrupted before its state was saved is not recognised by the next deploy
 * (which creates it again, or gets the API's conflict when its identity is unique).
 *
 * **Zone.** A child doesn't take its zone from its parent: it uses its own
 * `availabilityZone`, else the credentials' zone. When the parent lives in
 * another zone, pass the parent's along (`availabilityZone:
 * parent.availabilityZone`), or every call for it answers `NotFound`.
 *
 * @see https://betterstack.com/docs/cloud/load-balancers/
 *
 * ### Sending traffic to a server
 * **Example:** One server, over its private IP
 * ```typescript
 * const lb = yield* BetterStack.Cloud.LoadBalancer("edge", { type: "LB1" });
 * yield* BetterStack.Cloud.LoadBalancerTarget("web-1", {
 *   loadBalancerId: lb.id,
 *   type: "server",
 *   serverId: server.id,
 *   usePrivateIp: true,
 * });
 * ```
 *
 * ### Sending traffic to every server with a tag
 * **Example:** A label selector
 * ```typescript
 * yield* BetterStack.Cloud.LoadBalancerTarget("web", {
 *   loadBalancerId: lb.id,
 *   type: "label_selector",
 *   selector: { role: "web" },
 * });
 * ```
 *
 * ### Looking up an existing target
 * **Example:** By load balancer and id
 * ```typescript
 * const existing = BetterStack.Cloud.LoadBalancerTarget.lookup({ loadBalancerId: "42", id: "7" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const LoadBalancerTarget = Resource<LoadBalancerTarget>(
  "BetterStack.Cloud.LoadBalancerTarget",
);

export const LoadBalancerTargetProvider = () =>
  crud(LoadBalancerTarget, {
    ops: {
      create: Cloud.createLoadBalancerTarget,
      delete: Cloud.deleteLoadBalancerTarget,
      // Not paginated; items don't carry the parent id, so it is stamped from the request.
      list: listWithParent(unpaged(Cloud.listLoadBalancerTarget), ["loadBalancerId"]),
    },
    key: (target) => ({ loadBalancerId: target.loadBalancerId, id: target.id }),
    toAttributes: (target, props) => ({
      ...target,
      id: String(target.id),
      loadBalancerId: parentIdOf("loadBalancerId", target, props),
      selector: parseSelector(target.selector),
    }),
    // No get endpoint: read lists the load balancer's targets. A missing load
    // balancer answers NotFound, so a target is gone with its parent. Without
    // an id (adoption) the natural key matches: the same server, or the same selector.
    readViaList: {
      input: (target) => ({ loadBalancerId: target.loadBalancerId }),
      match: (item, target) =>
        target.id !== undefined ? String(item.id) === String(target.id) : sameTarget(item, target),
    },
    // A load balancer takes each server once: a replacement that keeps the
    // load balancer and the server (or selector), e.g. a `usePrivateIp`
    // change, deletes the old target first.
    deleteFirst: (news, olds) =>
      news.loadBalancerId === olds.loadBalancerId && sameTarget(olds, news),
    // A load balancer has each server once, and a selector names its servers.
    adoptBy: {
      key: (props) => ({
        loadBalancerId: props.loadBalancerId,
        type: props.type,
        serverId: props.serverId,
        selector: props.selector,
      }),
    },
    list: {
      parents: Cloud.listLoadBalancer.items({}).pipe(
        Stream.filter((lb) => lb.status !== "destroyed"),
        Stream.map((lb) => ({ loadBalancerId: String(lb.id) })),
        Stream.runCollect,
        Effect.map((parents) => Array.from(parents)),
      ),
    },
    lookup: { key: ({ loadBalancerId, id }) => ({ loadBalancerId, id }) },
    stables: ["id", "loadBalancerId", "availabilityZone", "type", "createdAt"],
  });
