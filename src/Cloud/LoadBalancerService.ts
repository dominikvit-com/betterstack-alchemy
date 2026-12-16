import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { crud } from "../internal/crud.ts";
import { listWithParent, parentIdOf } from "../internal/ops.ts";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import { unpaged } from "../internal/unpaged.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link LoadBalancerService}. */
export interface LoadBalancerServiceProps
  extends
    Omit<Cloud.CreateLoadBalancerServiceRequest, "availabilityZone" | "loadBalancerId">,
    ZoneProp {
  /** The load balancer the service belongs to (`lb.id`). Changing it replaces the service. */
  loadBalancerId: string;
}

/** Attributes of {@link LoadBalancerService}: the service as the API returns it. */
export interface LoadBalancerServiceAttributes
  extends Omit<Cloud.LoadBalancerService, "id" | "loadBalancerId">, ZoneAttribute {
  /** The service's ID. */
  id: string;
  /** The load balancer the service belongs to. */
  loadBalancerId: string;
}

/** Props for {@link LoadBalancerService.lookup}. */
export interface LoadBalancerServiceLookup {
  /** The load balancer the service belongs to. */
  loadBalancerId: string;
  /** The service's ID. */
  id: string;
  /** Zone the load balancer lives in. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type LoadBalancerService = Resource<
  "BetterStack.Cloud.LoadBalancerService",
  LoadBalancerServiceProps,
  LoadBalancerServiceAttributes,
  never,
  Providers,
  LoadBalancerServiceLookup
>;

/**
 * A service of a Better Stack Cloud {@link LoadBalancer}: it listens on one
 * port (`listenPort`) for `tcp`, `udp`, `http` or `https` traffic and
 * forwards it to `destinationPort` on the load balancer's healthy targets.
 * Each service checks its targets' health on its own, and reports it in
 * `targetHealth`.
 *
 * Every setting changes in place; only `loadBalancerId` (and the zone)
 * replaces the service. Services are free; they go away with their load
 * balancer.
 *
 * - `https` terminates TLS with the `Cloud.Certificate`s in `certificateIds`
 *   (at least one), and `redirectHttp: true` redirects plain HTTP to it.
 * - `healthCheck` is merged on update: a field you remove from the config
 *   keeps its last value on the API (set it explicitly to change it).
 *   Without one, `tcp`/`udp` services check a TCP connect and `http`/`https`
 *   services an HTTP request, on `destinationPort`.
 * - `stickySessions` (http/https) pins a client to a target with a cookie.
 * - `proxyProtocol: "v1" | "v2"` tells the targets the client's address.
 * - Ports `8402` and `9901` are the load balancer's own.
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
 * ### Listening for traffic
 * **Example:** Forward TCP port 80 to 8080
 * ```typescript
 * const lb = yield* BetterStack.Cloud.LoadBalancer("edge", { type: "LB1" });
 * yield* BetterStack.Cloud.LoadBalancerService("http", {
 *   loadBalancerId: lb.id,
 *   protocol: "tcp",
 *   listenPort: 80,
 *   destinationPort: 8080,
 * });
 * ```
 *
 * ### Health checks
 * **Example:** An HTTP check on `/health` every 10 seconds
 * ```typescript
 * yield* BetterStack.Cloud.LoadBalancerService("api", {
 *   loadBalancerId: lb.id,
 *   protocol: "http",
 *   listenPort: 80,
 *   destinationPort: 3000,
 *   healthCheck: {
 *     protocol: "http",
 *     path: "/health",
 *     statusCodes: "2??",
 *     intervalSeconds: 10,
 *     timeoutSeconds: 5,
 *     retries: 3,
 *   },
 *   stickySessions: true,
 * });
 * ```
 *
 * ### HTTPS
 * **Example:** Terminate TLS and redirect plain HTTP
 * ```typescript
 * yield* BetterStack.Cloud.LoadBalancerService("https", {
 *   loadBalancerId: lb.id,
 *   protocol: "https",
 *   listenPort: 443,
 *   destinationPort: 3000,
 *   certificateIds: [certificateId],
 *   redirectHttp: true,
 * });
 * ```
 *
 * ### Looking up an existing service
 * **Example:** By load balancer and id
 * ```typescript
 * const existing = BetterStack.Cloud.LoadBalancerService.lookup({ loadBalancerId: "42", id: "7" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const LoadBalancerService = Resource<LoadBalancerService>(
  "BetterStack.Cloud.LoadBalancerService",
);

export const LoadBalancerServiceProvider = () =>
  crud(LoadBalancerService, {
    ops: {
      create: Cloud.createLoadBalancerService,
      update: Cloud.updateLoadBalancerService,
      delete: Cloud.deleteLoadBalancerService,
      // Not paginated; items don't carry the parent id, so it is stamped from the request.
      list: listWithParent(unpaged(Cloud.listLoadBalancerService), ["loadBalancerId"]),
    },
    key: (service) => ({ loadBalancerId: service.loadBalancerId, id: service.id }),
    toAttributes: (service, props) => ({
      ...service,
      id: String(service.id),
      loadBalancerId: parentIdOf("loadBalancerId", service, props),
    }),
    // No get endpoint: read lists the load balancer's services. A missing load
    // balancer answers NotFound, so a service is gone with its parent. Without
    // an id (adoption) the natural key matches: protocol and listen port.
    readViaList: {
      input: (service) => ({ loadBalancerId: service.loadBalancerId }),
      match: (item, service) =>
        service.id !== undefined
          ? String(item.id) === String(service.id)
          : item.listenPort === service.listenPort && item.protocol === service.protocol,
    },
    adoptBy: {
      key: (props) => ({
        loadBalancerId: props.loadBalancerId,
        listenPort: props.listenPort,
        protocol: props.protocol,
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
    stables: ["id", "loadBalancerId", "availabilityZone", "createdAt"],
  });
