import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { crud } from "../internal/crud.ts";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link ServerPrivateIp}. Every change replaces the address (there is no update). */
export interface ServerPrivateIpProps
  extends Omit<Cloud.CreateServerPrivateIpRequest, "availabilityZone">, ZoneProp {}

/** Attributes of {@link ServerPrivateIp}. */
export interface ServerPrivateIpAttributes
  extends Omit<Cloud.ServerPrivateIp, "id" | "serverId">, ZoneAttribute {
  /** The address's ID on the server. */
  id: string;
  /** The ID of the server that has the address. */
  serverId: string;
}

/** Props for {@link ServerPrivateIp.lookup}. */
export interface ServerPrivateIpLookup {
  /** The server's ID. */
  serverId: string;
  /** The address's ID. */
  id: string;
  /** Zone, such as `us-west-2a`. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type ServerPrivateIp = Resource<
  "BetterStack.Cloud.ServerPrivateIp",
  ServerPrivateIpProps,
  ServerPrivateIpAttributes,
  never,
  Providers,
  ServerPrivateIpLookup
>;

/**
 * A fixed private IP of a server in one of its private networks. The server
 * must already be attached to the network (`networkIds` on the
 * `Cloud.Server`); leave `ipAddress` out to get the next free address.
 * There is no update: changing anything replaces the address. It goes away
 * with its server.
 *
 * **Ownership.** The API keeps no `metadata` for it and it has no generated name,
 * so nothing marks it as this stack's: `list` enumerates it under every parent, and a
 * create interrupted before its state was saved is not recognised by the next deploy
 * (which creates it again, or gets the API's conflict when its identity is unique).
 *
 * A replacement that keeps a fixed `ipAddress` (moving it to another server
 * on the same network) deletes the old address first: the address is
 * unique in its network (`IpAlreadyAssigned`).
 *
 * **Verified live** (2026-12-01): a fixed address created on a server and
 * configured on its interface (`ip addr`). NOT live-verified: replacement,
 * a generated address.
 *
 * @see https://betterstack.com/docs/cloud/networks/private-networks/
 *
 * ### Pinning an address
 * **Example:** `10.0.0.5` in the server's network
 * ```typescript
 * const ip = yield* BetterStack.Cloud.ServerPrivateIp("web-ip", {
 *   serverId: server.id,
 *   networkId: network.id,
 *   ipAddress: "10.0.0.5",
 * });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const ServerPrivateIp = Resource<ServerPrivateIp>("BetterStack.Cloud.ServerPrivateIp");

export const ServerPrivateIpProvider = () =>
  crud(ServerPrivateIp, {
    ops: {
      create: Cloud.createServerPrivateIp,
      delete: Cloud.deleteServerPrivateIp,
      list: Cloud.listServerPrivateIp,
    },
    key: (ip) => ({ serverId: ip.serverId, id: ip.id }),
    // A fixed address is unique in its network: a replacement that keeps it (another server on
    // the same network) must free it first, or the create is refused `IpAlreadyAssigned` (Y4).
    deleteFirst: (news, olds) => news.ipAddress !== undefined && news.ipAddress === olds.ipAddress,
    toAttributes: (ip, props) => ({
      ...ip,
      id: String(ip.id),
      serverId: String(ip.serverId ?? props?.serverId),
    }),
    // No get: read the server's list and find the id (a 404 on the server = gone with it).
    readViaList: {
      input: (ip) => ({ serverId: ip.serverId }),
      match: (item, ip) => String(item.id) === ip.id,
    },
    list: {
      parents: Cloud.listServer.items({}).pipe(
        Stream.filter((server) => server.status !== "destroyed" && server.status !== "terminated"),
        Stream.map((server) => ({ serverId: String(server.id) })),
        Stream.runCollect,
        Effect.map((servers) => Array.from(servers)),
      ),
    },
    lookup: { key: ({ serverId, id }) => ({ serverId, id }) },
    stables: ["id", "serverId", "networkId", "availabilityZone", "createdAt"],
  });
