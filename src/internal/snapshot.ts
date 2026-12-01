import type * as Provider from "alchemy/Provider";
/**
 * On-demand Cloud snapshots: what `Cloud.Snapshot` (a server's disk),
 * `Cloud.VolumeSnapshot` and the four database engines' snapshots
 * (`Cloud.PostgresSnapshot`, `MySQLSnapshot`, `ClickHouseSnapshot`,
 * `ValkeySnapshot`) have in common, from the Cloud API reference:
 *
 * - **async create**: a create answers `202` with `status: "pending"`; the
 *   snapshot becomes `available` (ready to restore) or `failed` (with a
 *   `failure_reason`). The create is waited on until `available`, and a
 *   `failed` snapshot fails the wait with `WaitFailed` (`crud` then deletes
 *   it: it is unusable).
 * - **async delete**: a delete answers the snapshot as `deleting` "until
 *   we've removed its data", then it is gone; `deleting` therefore reads as
 *   gone. A snapshot that is still `pending` (or already `deleting`) refuses
 *   the delete with `409`, so the delete is retried on that, bounded
 *   ({@link retryBusyDelete}).
 * - **ownership**: every snapshot keeps a `metadata` string map, which
 *   carries the `alchemy` marker (`./ownership.ts`); `list` therefore returns
 *   only Alchemy-created snapshots, never the ones a snapshot schedule took.
 *
 * The database snapshots share one more thing, built here by
 * {@link databaseSnapshot}: each engine has two address forms with the same
 * store, by instance (`/v1/postgres/{postgres_id}/snapshots/{id}`) and flat
 * by snapshot id (`/v1/postgres-snapshots/{id}`). A snapshot outlives its
 * instance ("The instance's snapshots stay"), so the object is addressed by
 * its id alone through the flat forms (get, delete, list across instances
 * with the instance as a filter); the instance id stays a create-only prop,
 * so changing it replaces the snapshot. There is no update operation: every
 * prop (`name`, `metadata`, the instance) replaces.
 *
 * Wait and retry budgets default to {@link SNAPSHOT_WAITS} (the API
 * documents no duration) and are overridden with a `WaitBudgets` layer
 * (`./budget.ts`) per phase: `create`, `retryCreate`, `retryDelete`.
 */
import type { ResourceClassLike, ResourceLike } from "alchemy/Resource";
import type * as Layer from "effect/Layer";
import type { WaitBudget } from "./budget.ts";
import { type Call, crud, type CrudRequirements, type ListCall, type Tagged } from "./crud.ts";
import type { WaitPolicy } from "./wait.ts";

/** The members every snapshot has in common. */
export interface SnapshotLike {
  readonly id?: unknown;
  readonly name?: string | undefined;
  readonly status?: string | undefined;
}

/**
 * Live budgets. The API documents no duration: a snapshot copies a whole
 * disk (a volume holds up to 3 TiB), so creation is given an hour; a delete
 * refused while the snapshot is still `pending` is retried for half an hour;
 * a create refused because the source is busy (another snapshot of it in
 * progress) for ten minutes.
 */
export const SNAPSHOT_WAITS = {
  create: { timeout: "60 minutes", interval: "10 seconds" },
  retryDelete: { timeout: "30 minutes", interval: "10 seconds" },
  retryCreate: { timeout: "10 minutes", interval: "10 seconds" },
} as const satisfies Record<string, WaitBudget>;

/** The create wait: `available`, or `WaitFailed` on `failed`. */
export const snapshotReady = <Res extends SnapshotLike>(): WaitPolicy<Res> => ({
  until: (state) => state?.status === "available",
  failWhen: (state) => state.status === "failed",
  timeout: SNAPSHOT_WAITS.create.timeout,
  interval: SNAPSHOT_WAITS.create.interval,
});

/** A snapshot whose data is being removed is gone (it 404s once the removal finishes). */
export const snapshotGone = (snapshot: SnapshotLike): boolean => snapshot.status === "deleting";

/**
 * Retry a delete the API refuses with `409` while the snapshot is still
 * being taken, on the most specific typed tags the operation has: server
 * snapshots `SnapshotBusy` (`snapshot_busy`), volume snapshots
 * `VolumeSnapshotBusy` (`volume_snapshot_busy`). The database snapshots are
 * deleted through their flat address (`delete_flat_<engine>_snapshot`),
 * whose documented 409 carries no code ("The snapshot is still being
 * created or already being deleted"), so they retry on the generic
 * `Conflict` (only Valkey's by-instance delete documents `snapshot_busy`).
 */
export const retryBusyDelete = (...tags: ReadonlyArray<string>) => ({
  while: (error: Tagged) => tags.includes(error._tag),
  timeout: SNAPSHOT_WAITS.retryDelete.timeout,
  interval: SNAPSHOT_WAITS.retryDelete.interval,
});

/**
 * Retry a create the API refuses because the source is busy for a while: a
 * server or volume with a snapshot already in progress (two snapshots of it
 * in one deploy), a rescale. Only the typed codes that name a transient
 * state: `ServerSnapshotting`, `ServerRescaling`, `VolumeBusy`, `ValkeyBusy`.
 */
export const retryBusyCreate = (...tags: ReadonlyArray<string>) => ({
  while: (error: Tagged) => tags.includes(error._tag),
  timeout: SNAPSHOT_WAITS.retryCreate.timeout,
  interval: SNAPSHOT_WAITS.retryCreate.interval,
});

/** Name match for `lookup`/`adoptBy`, under the parent when one is given. */
export const matchesName =
  (parentProp: string) =>
  (wanted: { readonly name?: string | undefined }, item: SnapshotLike): boolean => {
    const parent = (wanted as Record<string, unknown>)[parentProp];
    return (
      item.name === wanted.name &&
      (parent === undefined ||
        String((item as Record<string, unknown>)[parentProp]) === String(parent))
    );
  };

/** Each operation keeps its own typed errors; `crud` only branches on their tags. */
export interface DatabaseSnapshotSpec<Res extends SnapshotLike> {
  /** The instance's prop/attribute: `postgresId`, `mysqlId`, `clickhouseId`, `valkeyId`. */
  readonly parent: string;
  /** Typed codes that refuse a create while the instance is busy (retried, bounded). */
  readonly busy?: ReadonlyArray<string>;
  readonly ops: {
    /** `create_<engine>_snapshot` (by instance). */
    readonly create: Call<Res, Tagged>;
    /** `get_flat_<engine>_snapshot` (by snapshot id). */
    readonly read: Call<Res, Tagged>;
    /** `delete_flat_<engine>_snapshot` (by snapshot id). */
    readonly delete: Call<unknown, Tagged>;
    /** `list_flat_<engine>_snapshot` (every instance's, filterable by instance). */
    readonly list: ListCall<Res, Tagged>;
  };
}

/** Build the provider layer of a database engine's on-demand snapshot. */
export const databaseSnapshot = <R extends ResourceLike, Res extends SnapshotLike>(
  resource: ResourceClassLike<R>,
  spec: DatabaseSnapshotSpec<Res>,
): Layer.Layer<Provider.Provider<R>, never, CrudRequirements> => {
  const { parent } = spec;
  const byName = matchesName(parent);
  return crud(resource, {
    ops: spec.ops,
    key: (snapshot: any) => ({ id: snapshot.id }),
    toAttributes: (snapshot, props: any) => {
      const record = snapshot as Record<string, unknown>;
      const instance = record[parent] ?? props?.[parent];
      return {
        ...record,
        id: String(snapshot.id),
        ...(instance === undefined || instance === null ? {} : { [parent]: String(instance) }),
      };
    },
    goneWhen: snapshotGone,
    wait: { create: snapshotReady<Res>() },
    // A pending snapshot refuses the delete ("Delete an available or failed snapshot").
    retryDelete: retryBusyDelete("Conflict"),
    ...(spec.busy === undefined ? {} : { retryCreate: retryBusyCreate(...spec.busy) }),
    // Ownership: an `alchemy` marker in `metadata` (`./ownership.ts`).
    owner: { metadata: "metadata" as never },
    // A name is not unique (the default is the instance name and the date): a lookup or
    // an adoption by name needs exactly one live match, under the instance when given.
    lookup: {
      match: (lookup: any, item) => lookup.name !== undefined && byName(lookup, item),
    },
    adoptBy: {
      match: (props: any) =>
        props.name === undefined
          ? undefined
          : (item: Res) => item.status !== "failed" && byName(props, item),
    },
    stables: ["id", parent, "availabilityZone", "createdAt", "snapshotType"],
  });
};
