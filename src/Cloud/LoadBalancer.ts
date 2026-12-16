import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { syncAttachments } from "../internal/attachments.ts";
import { budgetsFor, type WaitBudget } from "../internal/budget.ts";
import { crud } from "../internal/crud.ts";
import type { TeamProp, ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import { waitFor, type WaitPolicy } from "../internal/wait.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";
import { type LoadBalancerTargetSelector, parseSelector } from "./LoadBalancerTarget.ts";

/** Props of {@link LoadBalancer}. */
export interface LoadBalancerProps
  extends
    Omit<
      Cloud.CreateLoadBalancerRequest,
      | "teamId"
      | "availabilityZone"
      | "name"
      | "type"
      | "term"
      | "networkIds"
      | "firewallIds"
      // `Cloud.LoadBalancerService` and `Cloud.LoadBalancerTarget`.
      | "services"
      | "targets"
    >,
    TeamProp,
    ZoneProp {
  /** The load balancer's name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
  /**
   * The load balancer's type, such as `LB1` (`listLoadBalancerType` lists
   * them). Changing it rescales the load balancer in place, and the deploy
   * waits until it is `running` with the new type.
   */
  type: string;
  /**
   * The billing term, `monthly` (the default) or `annual`. `annual` commits
   * you to paying for a year. A change applies at once, in place: billing
   * ends the current term and starts the new one.
   */
  term?: "monthly" | "annual";
  /**
   * The IDs of the private networks to attach (`network.id`). Changes attach
   * and detach in place. Leaving the prop out keeps whatever is attached;
   * `[]` detaches every network.
   */
  networkIds?: ReadonlyArray<string>;
  /**
   * The ID of the firewall to attach, at most one (`firewall.id`). A change
   * detaches the old firewall before attaching the new one, in place. Leaving
   * the prop out keeps whatever is attached; `[]` detaches it.
   */
  firewallIds?: ReadonlyArray<string>;
}

/** A target as the load balancer lists it, with its selector parsed from JSON text. */
export interface LoadBalancerTargetSummary extends Omit<Cloud.LoadBalancerTargetsItem, "selector"> {
  /** The label selector of a `label_selector` target, as an object (the wire carries it as JSON text). */
  selector?: LoadBalancerTargetSelector | string | null | undefined;
}

/** Attributes of {@link LoadBalancer}: the load balancer as the API returns it. */
export interface LoadBalancerAttributes
  extends Omit<Cloud.LoadBalancer, "id" | "targets">, ZoneAttribute {
  /** The load balancer's ID. Pass it to {@link LoadBalancerService} and {@link LoadBalancerTarget}. */
  id: string;
  /**
   * The targets added with {@link LoadBalancerTarget}. A `label_selector`
   * target shows as one entry. Its `selector` is parsed into an object.
   */
  targets?: ReadonlyArray<LoadBalancerTargetSummary> | undefined;
}

/** Props for {@link LoadBalancer.lookup}: find a load balancer this stack doesn't manage. */
export type LoadBalancerLookup =
  | {
      /** The load balancer's ID. */
      id: string;
      /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    }
  | {
      /** The load balancer's name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    };

export type LoadBalancer = Resource<
  "BetterStack.Cloud.LoadBalancer",
  LoadBalancerProps,
  LoadBalancerAttributes,
  never,
  Providers,
  LoadBalancerLookup
>;

const FAILED = ["failed", "destroyed"];

/** Live wait budgets (overridable per phase with a `WaitBudgets` layer, see `internal/budget.ts`). */
export const LOAD_BALANCER_WAITS = {
  /** Provisioning a new load balancer. */
  create: { timeout: "20 minutes", interval: "5 seconds" },
  /** A rescale to another type. */
  rescale: { timeout: "20 minutes", interval: "5 seconds" },
  /** Back to `running` after an in-place change. */
  update: { timeout: "10 minutes", interval: "5 seconds" },
  /** A delete: accepted with 202, the object answers until it is gone. */
  delete: { timeout: "15 minutes", interval: "5 seconds" },
} as const satisfies Record<string, WaitBudget>;

/** `provisioning` (create) or settling (update) until `running`; `failed` stops the deploy. */
const runningWait = (budget: WaitBudget): WaitPolicy<Cloud.LoadBalancer> => ({
  until: (lb) => lb?.status === "running",
  failWhen: (lb) => FAILED.includes(lb.status ?? ""),
  ...budget,
});

/**
 * Rescale: `rescaling` until `running` with the requested type. The load
 * balancer returns to `running` even when the change didn't finish, so
 * `running` with another type is a failure (as the Terraform provider reads it).
 */
const rescaleWait = (type: string, budget: WaitBudget): WaitPolicy<Cloud.LoadBalancer> => ({
  until: (lb) => lb?.status === "running" && lb.type === type,
  failWhen: (lb) => FAILED.includes(lb.status ?? "") || lb.status === "running",
  ...budget,
});

/**
 * A Better Stack Cloud load balancer: spreads TCP, UDP, HTTP and HTTPS
 * traffic over your servers. It has **services** that listen for traffic
 * ({@link LoadBalancerService}: protocol, ports, health check, TLS, sticky
 * sessions) and **targets** that receive it ({@link LoadBalancerTarget}: a
 * server, or every server with a tag). Both are their own resources that
 * take the load balancer's `id`, so adding a service or a target never
 * touches the load balancer itself.
 *
 * A load balancer bills by its `type` for the billing `term`: `monthly` by
 * default; `annual` commits you to paying for a year. Creating one waits
 * until it is `running` (up to 20 minutes; `failed` stops the deploy).
 *
 * What changes in place: `name`, `algorithm`, `metadata`, `term` (update);
 * `type` (a rescale, waited for until `running` with the new type);
 * `networkIds` and `firewallIds` (attach/detach actions). `teamId` and
 * `availabilityZone` replace it. Deleting it removes its services and
 * targets; it may still answer with `status: "destroyed"` for a while,
 * which counts as gone.
 *
 * Coming from Hetzner: `services[]` and `targets[]` of a Hetzner load
 * balancer are separate resources here, `services[].healthCheck` is
 * `LoadBalancerService.healthCheck`, a server target is
 * `LoadBalancerTarget({ type: "server", serverId })`, a label selector
 * target is `type: "label_selector"`, and `networks` is `networkIds`.
 *
 * **Ownership.** Every object the stack creates carries an `alchemy` entry in its
 * `metadata` (`<stack>/<stage>/<resource id>#<instance>`), added on every write and left out of
 * the attributes and of diffs; your own keys are untouched (it takes one of the 10
 * slots). A deploy that lost track of an object it created (a create that failed or
 * was interrupted after the API accepted it) finds it by that marker and converges
 * it instead of creating another; `list` (and so `alchemy nuke`) returns only
 * Alchemy-created objects; an object that matches but carries no marker of this
 * resource is taken over only with `--adopt`.
 *
 * @see https://betterstack.com/docs/cloud/load-balancers/
 *
 * ### Creating a load balancer
 * **Example:** A load balancer with an HTTP service and a server target
 * ```typescript
 * const lb = yield* BetterStack.Cloud.LoadBalancer("edge", {
 *   type: "LB1",
 *   algorithm: "least_connections",
 * });
 * yield* BetterStack.Cloud.LoadBalancerService("http", {
 *   loadBalancerId: lb.id,
 *   protocol: "http",
 *   listenPort: 80,
 *   destinationPort: 8080,
 *   healthCheck: { protocol: "http", path: "/health" },
 * });
 * yield* BetterStack.Cloud.LoadBalancerTarget("web", {
 *   loadBalancerId: lb.id,
 *   type: "server",
 *   serverId: server.id,
 * });
 * ```
 *
 * ### Private networks and firewalls
 * **Example:** Reach targets over a private network, behind a firewall
 * ```typescript
 * const network = yield* BetterStack.Cloud.Network("private", {
 *   ipPrefix: "10.0.0.0",
 *   ipPrefixLength: 24,
 * });
 * const lb = yield* BetterStack.Cloud.LoadBalancer("internal", {
 *   type: "LB1",
 *   networkIds: [network.id],
 *   firewallIds: [firewallId],
 * });
 * yield* BetterStack.Cloud.LoadBalancerTarget("workers", {
 *   loadBalancerId: lb.id,
 *   type: "label_selector",
 *   selector: { role: "worker" },
 *   usePrivateIp: true,
 * });
 * ```
 *
 * ### Rescaling
 * **Example:** Change the type in place
 * ```typescript
 * const lb = yield* BetterStack.Cloud.LoadBalancer("edge", { type: "LB2" });
 * ```
 *
 * ### Looking up an existing load balancer
 * **Example:** Reference a load balancer by id
 * ```typescript
 * const existing = BetterStack.Cloud.LoadBalancer.lookup({ id: "42" });
 * ```
 *
 * **Example:** Reference a load balancer by name (fails with `AmbiguousLookup` when several share it)
 * ```typescript
 * const byName = BetterStack.Cloud.LoadBalancer.lookup({ name: "web-lb" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const LoadBalancer = Resource<LoadBalancer>("BetterStack.Cloud.LoadBalancer");

export const LoadBalancerProvider = () =>
  Layer.unwrap(
    Effect.map(budgetsFor(LoadBalancer.Type), (budgetOf) =>
      crud(LoadBalancer, {
        ops: {
          create: Cloud.createLoadBalancer,
          read: Cloud.getLoadBalancer,
          update: Cloud.updateLoadBalancer,
          delete: Cloud.deleteLoadBalancer,
          list: Cloud.listLoadBalancer,
        },
        key: (lb) => ({ id: lb.id }),
        // Ownership: an `alchemy` marker in `metadata` (see the Ownership note in the JSDoc).
        owner: { metadata: "metadata" },
        // The spec leaves the wire type of `id` open (`unknown`); a target's
        // `selector` is JSON text in `targets[]` and an object everywhere else.
        toAttributes: (lb) => ({
          ...lb,
          id: String(lb.id),
          ...(lb.targets !== undefined
            ? {
                targets: lb.targets.map((target) => ({
                  ...target,
                  selector: parseSelector(target.selector),
                })),
              }
            : {}),
        }),
        physicalName: { prop: "name" },
        // The API keeps answering `status: "destroyed"` for a while after delete.
        goneWhen: (lb) => lb.status === "destroyed",
        wait: {
          create: runningWait(budgetOf("create", LOAD_BALANCER_WAITS.create)),
          // Read again after in-place actions, so the attributes show their effect.
          update: runningWait(budgetOf("update", LOAD_BALANCER_WAITS.update)),
          // Until gone (404, or `destroyed`): a network or firewall deleted after it
          // must not still be held.
          delete: budgetOf("delete", LOAD_BALANCER_WAITS.delete),
        },
        inPlace: {
          type: {
            set: (lb, type: string) =>
              Cloud.rescaleLoadBalancer({
                id: lb.id,
                availabilityZone: lb.availabilityZone,
                type,
              }).pipe(
                Effect.andThen(
                  waitFor(
                    Cloud.getLoadBalancer({ id: lb.id, availabilityZone: lb.availabilityZone }),
                    rescaleWait(type, budgetOf("rescale", LOAD_BALANCER_WAITS.rescale)),
                    { resourceType: LoadBalancer.Type, phase: "rescale" },
                  ),
                ),
              ),
            onCreate: true,
          },
          // Set-style (not item-wise): detaches run before attaches (one firewall
          // at most), and a prop left out of the config keeps what is attached.
          networkIds: {
            set: (lb, networkIds: ReadonlyArray<string>, previous) =>
              syncAttachments({
                current: lb.networkIds ?? previous,
                desired: networkIds,
                attach: (networkId) =>
                  Cloud.attachLoadBalancerNetwork({
                    id: lb.id,
                    availabilityZone: lb.availabilityZone,
                    networkId,
                  }),
                detach: (networkId) =>
                  Cloud.detachLoadBalancerNetwork({
                    id: lb.id,
                    availabilityZone: lb.availabilityZone,
                    networkId,
                  }),
              }),
            onCreate: true,
          },
          firewallIds: {
            set: (lb, firewallIds: ReadonlyArray<string>, previous) =>
              syncAttachments({
                current: lb.firewallIds ?? previous,
                desired: firewallIds,
                attach: (firewallId) =>
                  Cloud.attachLoadBalancerFirewall({
                    id: lb.id,
                    availabilityZone: lb.availabilityZone,
                    firewallId,
                  }),
                detach: (firewallId) =>
                  Cloud.detachLoadBalancerFirewall({
                    id: lb.id,
                    availabilityZone: lb.availabilityZone,
                    firewallId,
                  }),
              }),
            onCreate: true,
          },
        },
        // Names aren't unique: adopt only a load balancer with the same explicit name and type.
        adoptBy: {
          match: (props) =>
            props.name === undefined
              ? undefined
              : (lb) =>
                  lb.name === props.name && lb.type === props.type && lb.status !== "destroyed",
        },
        lookup: { match: (lookup, lb) => "name" in lookup && lb.name === lookup.name },
        stables: ["id", "teamId", "availabilityZone", "createdAt"],
      }),
    ),
  );
