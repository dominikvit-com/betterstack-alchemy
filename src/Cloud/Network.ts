import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp, ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link Network}. */
export interface NetworkProps
  extends Omit<Cloud.CreateNetworkRequest, "teamId" | "name">, TeamProp, ZoneProp {
  /** The network's name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link Network}. */
export interface NetworkAttributes extends Omit<Cloud.Network, "id">, ZoneAttribute {
  /** The network's ID. */
  id: string;
}

/** Props for {@link Network.lookup}: find a network this stack doesn't manage. */
export interface NetworkLookup {
  /** The network's ID. */
  id: string;
  /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type Network = Resource<
  "BetterStack.Cloud.Network",
  NetworkProps,
  NetworkAttributes,
  never,
  Providers,
  NetworkLookup
>;

/**
 * A Better Stack Cloud private network. Servers attached to it get private
 * addresses from its IP range and reach each other without the public
 * internet. Networks are free.
 *
 * Only `name` can change in place: `ipPrefix`, `ipPrefixLength`, `teamId`
 * and `availabilityZone` replace the network.
 *
 * **Ownership.** The API keeps no `metadata` for it, so the generated `name` (it ends
 * in the resource instance's random suffix) is what identifies an object this stack
 * created: a create interrupted before its state was saved is found by that name on
 * the next deploy. An explicitly named object can't be told apart from someone
 * else's (it is taken over only with `--adopt`), and `list` returns every object.
 *
 * @see https://betterstack.com/docs/cloud/networks/private-networks/
 *
 * ### Creating a network
 * **Example:** A /24 private network
 * ```typescript
 * const network = yield* BetterStack.Cloud.Network("private", {
 *   ipPrefix: "10.0.0.0",
 *   ipPrefixLength: 24,
 * });
 * ```
 *
 * **Example:** Named, in a specific zone
 * ```typescript
 * yield* BetterStack.Cloud.Network("backend", {
 *   name: "backend",
 *   ipPrefix: "10.1.0.0",
 *   ipPrefixLength: 16,
 *   availabilityZone: "us-west-2a",
 * });
 * ```
 *
 * ### Looking up an existing network
 * **Example:** Reference a network by id
 * ```typescript
 * const existing = BetterStack.Cloud.Network.lookup({ id: "42" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const Network = Resource<Network>("BetterStack.Cloud.Network");

export const NetworkProvider = () =>
  crud(Network, {
    ops: {
      create: Cloud.createNetwork,
      read: Cloud.getNetwork,
      update: Cloud.updateNetwork,
      delete: Cloud.deleteNetwork,
      list: Cloud.listNetwork,
    },
    key: (network) => ({ id: network.id }),
    // Ownership: no `metadata`; the generated name identifies it (see the Ownership note in the JSDoc).
    owner: "name",
    // The spec leaves the wire type of `id` open (`unknown`); attributes carry it as a string.
    toAttributes: (network) => ({ ...network, id: String(network.id) }),
    physicalName: { prop: "name" },
    // Names aren't unique: adopt only a network with the same explicit name and range.
    adoptBy: {
      match: (props) =>
        props.name === undefined
          ? undefined
          : (network) =>
              network.name === props.name &&
              network.ipPrefix === props.ipPrefix &&
              network.ipPrefixLength === props.ipPrefixLength,
    },
    // A database, cluster or load balancer deleted in the same destroy still holds the
    // network for a while (the API answers 409 Conflict): retry, bounded, on that tag only.
    retryDelete: {
      while: (error) => error._tag === "Conflict",
      timeout: "5 minutes",
      interval: "10 seconds",
    },
    stables: ["id", "teamId", "availabilityZone", "ipPrefix", "ipPrefixLength", "createdAt"],
  });
