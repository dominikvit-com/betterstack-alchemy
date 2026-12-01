import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp, ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link ServerPool}. */
export interface ServerPoolProps
  extends
    Omit<Cloud.CreateServerPoolRequest, "teamId" | "availabilityZone" | "name">,
    TeamProp,
    ZoneProp {
  /**
   * The pool's name, unique in the team: up to 63 lowercase letters, digits
   * and hyphens. Defaults to a unique name generated from the stack, stage
   * and logical id. Changes in place.
   */
  name?: string;
}

/** Attributes of {@link ServerPool}. */
export interface ServerPoolAttributes extends Omit<Cloud.ServerPool, "id">, ZoneAttribute {
  /** The pool's ID. */
  id: string;
}

/** Props for {@link ServerPool.lookup}. */
export interface ServerPoolLookup {
  /** The pool's ID. */
  id: string;
  /** Zone, such as `us-west-2a`. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type ServerPool = Resource<
  "BetterStack.Cloud.ServerPool",
  ServerPoolProps,
  ServerPoolAttributes,
  never,
  Providers,
  ServerPoolLookup
>;

/**
 * A server pool keeps warm servers of one type booted and waiting, so a
 * claim gets a running server in under a second. Warm servers are booted
 * and **billed** while they wait: `minSize`/`maxSize` set how many, and
 * `enabled: false` removes them all while keeping the settings.
 *
 * `image`, `snapshotId`, `serverType`, `publicIpv4`, `teamId` and
 * `availabilityZone` replace the pool; the sizes, multipliers,
 * `idleMinutes`, `enabled`, `defaults` and `name` change in place. Set one
 * of `image` or `snapshotId`. `defaults.metadata` is a JSON string of tags
 * (`JSON.stringify({ role: "worker" })`), as the API takes it.
 *
 * **Ownership.** The API keeps no `metadata` for it, so the generated `name` (it ends
 * in the resource instance's random suffix) is what identifies an object this stack
 * created: a create interrupted before its state was saved is found by that name on
 * the next deploy. An explicitly named object can't be told apart from someone
 * else's (it is taken over only with `--adopt`), and `list` returns every object.
 *
 * @see https://betterstack.com/docs/cloud/servers/
 *
 * ### Creating a pool
 * **Example:** Two warm AM1 servers
 * ```typescript
 * yield* BetterStack.Cloud.ServerPool("workers", {
 *   image: "ubuntu-26-04",
 *   serverType: "AM1",
 *   minSize: 1,
 *   maxSize: 2,
 *   defaults: { sshKeys: [key.slug] },
 * });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const ServerPool = Resource<ServerPool>("BetterStack.Cloud.ServerPool");

export const ServerPoolProvider = () =>
  crud(ServerPool, {
    ops: {
      create: Cloud.createServerPool,
      read: Cloud.getServerPool,
      update: Cloud.updateServerPool,
      delete: Cloud.deleteServerPool,
      list: Cloud.listServerPool,
    },
    key: (pool) => ({ id: pool.id }),
    // Ownership: no `metadata`; the generated name identifies it (see the Ownership note in the JSDoc).
    owner: "name",
    toAttributes: (pool) => ({ ...pool, id: String(pool.id) }),
    physicalName: { prop: "name", maxLength: 63, lowercase: true },
    // A name is unique in its team: an explicit one names the pool to adopt.
    adoptBy: {
      match: (props) => (props.name === undefined ? undefined : (pool) => pool.name === props.name),
    },
    stables: ["id", "teamId", "availabilityZone", "createdAt", "image", "serverType", "snapshotId"],
  });
