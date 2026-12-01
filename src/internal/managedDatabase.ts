/**
 * `managedDatabase(resource, spec)` — the provider shared by Better Stack
 * Cloud's managed database engines `Postgres`, `MySQL` and `Valkey`. They
 * have the same shape, and only what differs is declared per engine:
 *
 * - async create: the instance answers `provisioning` and is waited on until
 *   `running` (`failed` or `degraded` fail the wait; a `destroyed` one reads
 *   as gone, so that wait times out);
 * - `type` changes in place through `rescale_<engine>` and `engineVersion`
 *   through `upgrade_<engine>`, each waited on until the instance is
 *   `running` again with the requested value (a `running` instance still on
 *   the old value fails the wait, as the Terraform provider's waits do);
 * - `networkIds` / `firewallIds` change in place through
 *   `add_/remove_<engine>_network|firewall` (detach first, so the single
 *   allowed firewall can be swapped); removing them from the config keeps
 *   what is attached (catalog `keptOnRemovalFields`), an empty list detaches;
 * - a deleted instance keeps answering `status: "destroyed"` for a while:
 *   that reads as gone;
 * - the instance name is unique among the team's live instances of the
 *   engine: a replacement that keeps an explicit name deletes first, and an
 *   explicit name identifies the instance to adopt.
 *
 * Connection attributes come from two places: `host`, `port`, … from the
 * instance's `endpoint` (each engine's `connection`), and the user, password,
 * URIs and CA from the engine's credentials endpoint (`credentials`, merged
 * by `withCredentials` in `./connection.ts`, secrets `Redacted`).
 *
 * Wait budgets default to the live API's (minutes) and are overridden with a
 * `WaitBudgets` layer (`./budget.ts`), which offline tests use to poll the
 * mock every few milliseconds.
 */
import * as Provider from "alchemy/Provider";
import type { ResourceClassLike, ResourceLike } from "alchemy/Resource";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { BetterStackOpContext } from "../sdk/protocol.ts";
import { syncAttachments } from "./attachments.ts";
import { budgetsFor, type WaitBudget } from "./budget.ts";
import { type CredentialsSpec, withCredentials } from "./connection.ts";
import { type Call, crud, type CrudRequirements, type ListCall, type Tagged } from "./crud.ts";
import { type MigrationsSpec, withMigrations } from "./migrations.ts";
import { waitFor, type WaitPolicy } from "./wait.ts";

/** Statuses a managed instance never recovers from while it is waited on. */
export const FAILED_STATUSES: ReadonlyArray<string> = ["failed", "destroyed", "degraded"];

/** The members every managed database instance has in common. */
export interface ManagedInstance {
  readonly id?: unknown;
  readonly name?: string | undefined;
  readonly status?: string | undefined;
  readonly type?: string | undefined;
  readonly engineVersion?: string | undefined;
  readonly networkIds?: ReadonlyArray<string> | undefined;
  readonly firewallIds?: ReadonlyArray<string> | undefined;
}

/** An instance that runs read replicas (`replicaCount`, one `members` entry per node). */
interface ReplicatedInstance extends ManagedInstance {
  readonly replicaCount?: number | undefined;
  readonly members?:
    | ReadonlyArray<{ readonly role?: string | undefined; readonly status?: string | undefined }>
    | undefined;
}

/**
 * `true` once the instance runs exactly `count` replicas and every member is
 * `running`. Observed live (Postgres, 2026-12-01): after `replicaCount` 0 -> 1
 * the instance stays `running` and answers `replica_count: 1` at once, the
 * replica member appears about two minutes later as `provisioning`.
 */
export const replicasSettled = (state: ReplicatedInstance | undefined, count: number): boolean =>
  state?.status === "running" &&
  (state.members ?? []).filter((member) => member.role === "replica").length === count &&
  (state.members ?? []).every((member) => member.status === "running");

/** The attributes the helper relies on: the stringified id and the zone. */
interface InstanceAttrs {
  readonly id: string;
  readonly availabilityZone: string;
  readonly networkIds?: ReadonlyArray<string> | undefined;
  readonly firewallIds?: ReadonlyArray<string> | undefined;
}

/** An action addressed by the instance id (`{ id, availabilityZone, ...body }`). */
type Action<I, E extends Tagged> = (
  input: I & { id: string; availabilityZone?: string | undefined },
) => Effect.Effect<unknown, E, BetterStackOpContext>;

/** Live wait budgets: databases take minutes to provision, rescale and upgrade. */
export const DATABASE_WAITS = {
  /** Provisioning a new instance (the Terraform provider watches up to an hour). */
  create: { timeout: "30 minutes", interval: "10 seconds" },
  /** A rescale or an engine upgrade: data is copied to new members. */
  change: { timeout: "60 minutes", interval: "15 seconds" },
  /** A delete (the API accepts it with 202 and keeps answering until it is done). */
  delete: { timeout: "15 minutes", interval: "10 seconds" },
} as const satisfies Record<string, WaitBudget>;

export interface ManagedDatabaseSpec<Res extends ManagedInstance, _E extends Tagged = Tagged> {
  /** The engine's SDK operations. */
  readonly ops: {
    // Each operation has its own error union (the Cloud docs list codes per operation), so the
    // spec takes any typed error; resources branch on tags through `crud`'s options.
    readonly create: Call<Res, Tagged>;
    readonly read: Call<Res, Tagged>;
    readonly update: Call<unknown, Tagged>;
    readonly delete: Call<unknown, Tagged>;
    readonly list: ListCall<Res, Tagged>;
    readonly rescale: Action<{ type: string }, Tagged>;
    readonly upgrade: Action<{ engineVersion: string }, Tagged>;
    readonly addNetwork: Action<{ networkId: string }, Tagged>;
    readonly removeNetwork: Action<{ networkId: string }, Tagged>;
    readonly addFirewall: Action<{ firewallId: string }, Tagged>;
    readonly removeFirewall: Action<{ firewallId: string }, Tagged>;
  };
  /**
   * The connection attributes the engine derives from the API's response
   * (and the props, for what the API never returns, such as Postgres'
   * `database`). `props` is `undefined` for `list`/`lookup`.
   */
  readonly connection: (response: Res, props: any) => Record<string, unknown>;
  /** Props cleared with `null` when removed from the config (catalog `nullableOnUpdateFields`). */
  readonly nullOnRemove?: ReadonlyArray<string>;
  /** Attributes that never change for the life of the instance. */
  readonly stables?: ReadonlyArray<string>;
  /** `crud`'s `lookup` (a natural key such as `name`), passed through. */
  readonly lookup?: { readonly match?: (lookup: any, item: Res) => boolean };
  /** The engine's credentials endpoint, merged into the attributes (`./connection.ts`). */
  readonly credentials: CredentialsSpec<InstanceAttrs, any>;
  /** SQL engines: the `migrations` prop, applied after the credentials are read (`./migrations.ts`). */
  readonly migrations?: MigrationsSpec;
  /**
   * The engine reports its replicas in `members`: a create and a
   * `replicaCount` change wait until the replicas run (see {@link replicasSettled});
   * a change is sent on its own by the update operation.
   */
  readonly replicas?: boolean;
}

/** The wait after a rescale or upgrade: `running` again with the requested value. */
const settled = <Res extends ManagedInstance>(
  field: "type" | "engineVersion",
  requested: string,
  budget: WaitBudget,
): WaitPolicy<Res> => ({
  until: (state) => state?.status === "running" && state[field] === requested,
  failWhen: (state) =>
    FAILED_STATUSES.includes(state.status ?? "") ||
    (state.status === "running" && state[field] !== requested),
  timeout: budget.timeout,
  interval: budget.interval,
});

/** Build the provider layer of a managed database engine. */
export const managedDatabase = <
  R extends ResourceLike,
  Res extends ManagedInstance,
  E extends Tagged,
>(
  resource: ResourceClassLike<R>,
  spec: ManagedDatabaseSpec<Res, E>,
): Layer.Layer<Provider.Provider<R>, never, CrudRequirements> =>
  spec.migrations === undefined
    ? withCredentials(resource, managedInstance(resource, spec), spec.credentials)
    : withMigrations(
        resource,
        withCredentials(resource, managedInstance(resource, spec), spec.credentials),
        spec.migrations,
      );

/** The instance itself (without its credentials). */
const managedInstance = <R extends ResourceLike, Res extends ManagedInstance, E extends Tagged>(
  resource: ResourceClassLike<R>,
  spec: ManagedDatabaseSpec<Res, E>,
): Layer.Layer<Provider.Provider<R>, never, CrudRequirements> =>
  Layer.unwrap(
    Effect.map(budgetsFor(resource.Type), (budgetOf) => {
      const { ops } = spec;
      const type = resource.Type;
      const createBudget = budgetOf("create", DATABASE_WAITS.create);

      /** Poll the instance as it is (a `destroyed` one included, so the wait fails on it). */
      const poll = (attrs: InstanceAttrs) =>
        Effect.catchIf(
          ops.read({ id: attrs.id, availabilityZone: attrs.availabilityZone }),
          (error) => error._tag === "NotFound",
          () => Effect.succeed(undefined),
        );

      /** Run an action (rescale/upgrade), then wait until it settled. */
      const change =
        (field: "type" | "engineVersion", run: (attrs: InstanceAttrs, value: string) => any) =>
        (attrs: InstanceAttrs, value: unknown) =>
          // Already there (an adopted instance, a change made out of band): nothing to do.
          (attrs as unknown as Record<string, unknown>)[field] === String(value)
            ? Effect.void
            : Effect.andThen(
                run(attrs, String(value)) as Effect.Effect<unknown, E, BetterStackOpContext>,
                waitFor(
                  poll(attrs),
                  settled<Res>(field, String(value), budgetOf(field, DATABASE_WAITS.change)),
                  {
                    resourceType: type,
                    phase: field,
                  },
                ),
              );

      /** Converge networks or firewalls against what the instance has now. */
      const attachments =
        (
          field: "networkIds" | "firewallIds",
          attach: (
            attrs: InstanceAttrs,
            id: string,
          ) => Effect.Effect<unknown, Tagged, BetterStackOpContext>,
          detach: (
            attrs: InstanceAttrs,
            id: string,
          ) => Effect.Effect<unknown, Tagged, BetterStackOpContext>,
        ) =>
        (attrs: InstanceAttrs, value: unknown) =>
          syncAttachments<Tagged>({
            current: attrs[field],
            desired: (value ?? []) as ReadonlyArray<string>,
            attach: (id) => attach(attrs, id),
            detach: (id) => detach(attrs, id),
          });

      /** `replicaCount` changed: send it, wait until the replicas run (bounded). */
      const replicaCount = (attrs: InstanceAttrs, value: unknown) =>
        Effect.andThen(
          ops.update({
            id: attrs.id,
            availabilityZone: attrs.availabilityZone,
            replicaCount: Number(value),
          } as never) as Effect.Effect<unknown, E, BetterStackOpContext>,
          waitFor(
            poll(attrs),
            {
              until: (state) => replicasSettled(state as ReplicatedInstance, Number(value)),
              // Not `degraded`: a member being added or removed may report it on the way.
              failWhen: (state) => ["failed", "destroyed"].includes(state.status ?? ""),
              ...budgetOf("replicaCount", DATABASE_WAITS.change),
            } as WaitPolicy<Res>,
            { resourceType: type, phase: "replicaCount" },
          ),
        );

      return crud(resource, {
        ops: {
          create: ops.create,
          read: ops.read,
          update: ops.update,
          delete: ops.delete,
          list: ops.list,
        },
        key: (attrs: any) => ({ id: attrs.id }),
        toAttributes: (response, props) => ({
          ...(response as Record<string, unknown>),
          id: String(response.id),
          ...spec.connection(response, props),
        }),
        physicalName: { prop: "name" as any },
        // The name is unique among live instances: a replacement that keeps it frees it first.
        deleteFirst: (news: any, olds: any) => news.name !== undefined && news.name === olds.name,
        nullOnRemove: (spec.nullOnRemove ?? []) as any,
        inPlace: {
          // `set` runs only when the prop is in the config and differs from the
          // previous one; on create the value goes in the create body.
          type: {
            onCreate: true,
            set: change("type", (attrs, value) =>
              ops.rescale({ id: attrs.id, availabilityZone: attrs.availabilityZone, type: value }),
            ),
          },
          engineVersion: {
            onCreate: true,
            set: change("engineVersion", (attrs, value) =>
              ops.upgrade({
                id: attrs.id,
                availabilityZone: attrs.availabilityZone,
                engineVersion: value,
              }),
            ),
          },
          networkIds: {
            onCreate: true,
            set: attachments(
              "networkIds",
              (attrs, networkId) =>
                ops.addNetwork({
                  id: attrs.id,
                  availabilityZone: attrs.availabilityZone,
                  networkId,
                }),
              (attrs, networkId) =>
                ops.removeNetwork({
                  id: attrs.id,
                  availabilityZone: attrs.availabilityZone,
                  networkId,
                }),
            ),
          },
          ...(spec.replicas ? { replicaCount: { onCreate: true, set: replicaCount } } : {}),
          firewallIds: {
            onCreate: true,
            set: attachments(
              "firewallIds",
              (attrs, firewallId) =>
                ops.addFirewall({
                  id: attrs.id,
                  availabilityZone: attrs.availabilityZone,
                  firewallId,
                }),
              (attrs, firewallId) =>
                ops.removeFirewall({
                  id: attrs.id,
                  availabilityZone: attrs.availabilityZone,
                  firewallId,
                }),
            ),
          },
        } as any,
        goneWhen: (response) => response.status === "destroyed",
        // Ownership: an `alchemy` marker in `metadata` (`./ownership.ts`).
        owner: { metadata: "metadata" as never },
        wait: {
          create: {
            until: (state) =>
              state?.status === "running" &&
              (!spec.replicas ||
                replicasSettled(
                  state as ReplicatedInstance,
                  (state as ReplicatedInstance).replicaCount ?? 0,
                )),
            failWhen: (state) => FAILED_STATUSES.includes(state.status ?? ""),
            timeout: createBudget.timeout as Duration.Input,
            interval: createBudget.interval as Duration.Input,
          },
          // Not a wait: one read after an update, so the attributes show what
          // the in-place actions (rescale, upgrade, attach) changed.
          update: { until: () => true },
          // Until gone (404, or `destroyed`): a replacement that keeps the name, and a
          // network or firewall deleted right after, need the instance really gone.
          delete: {
            timeout: DATABASE_WAITS.delete.timeout,
            interval: DATABASE_WAITS.delete.interval,
          },
        },
        // An explicit name is unique among the team's live instances: it names the one to adopt.
        adoptBy: {
          match: (props: any) =>
            props.name === undefined
              ? undefined
              : (item: Res) =>
                  item.name === props.name &&
                  !["destroyed", "failed"].includes(item.status ?? "") &&
                  (props.teamId === undefined || (item as any).teamId === props.teamId),
        },
        stables: spec.stables ?? ["id", "teamId", "availabilityZone", "createdAt"],
        ...(spec.lookup === undefined ? {} : { lookup: spec.lookup }),
      });
    }),
  );

/**
 * The live instances of an engine, as `{ [key]: id }` parent inputs, for
 * `crud`'s `list: { parents }` on its children (databases, users, snapshot
 * schedules): `alchemy nuke` enumerates children per instance.
 */
export const instancesOf = <E extends Tagged>(
  list: ListCall<ManagedInstance, E>,
  key: string,
): Effect.Effect<ReadonlyArray<Record<string, unknown>>, E, BetterStackOpContext> =>
  Effect.map(Stream.runCollect(list.items({})), (instances) =>
    Array.from(instances)
      .filter((instance) => instance.status !== "destroyed")
      .map((instance) => ({ [key]: String(instance.id) })),
  );
