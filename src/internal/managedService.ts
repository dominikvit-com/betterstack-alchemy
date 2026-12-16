import type { Provider } from "alchemy/Provider";
/**
 * What Better Stack Cloud's managed services (ClickHouse, Kafka, Kubernetes)
 * have in common, once, for `crud`:
 *
 * - they provision asynchronously: a create answers at once and the object
 *   goes `provisioning` → `running` (a node pool: → `active`); a bounded
 *   {@link WaitPolicy} blocks until it is ready;
 * - some changes are their own action endpoints that run for minutes
 *   (`rescale_*` for the plan, `upgrade_*` for the version) and settle when
 *   the object is `running` again on the requested value; when the change
 *   does not complete, it is `running` on the old value (with a
 *   `status_message`);
 * - private networks and firewalls attach one at a time through
 *   `add_<x>_network` / `remove_<x>_network` and `add_<x>_firewall` /
 *   `remove_<x>_firewall`;
 * - a deleted object keeps answering with `status: "destroyed"` for a while,
 *   and its children (topics, users, node pools, snapshot schedules) go with
 *   it;
 * - some child collections have no pagination (node pools, Kubernetes
 *   snapshot schedules), or contain objects the API won't delete (a Kafka
 *   cluster's `default` user).
 *
 * Wait budgets are realistic for the live API (clusters take many minutes)
 * and are overridden by a `WaitBudgets` layer (`./budget.ts`), which offline
 * tests use so a test never sleeps for real.
 */
import type { ResourceClassLike, ResourceLike } from "alchemy/Resource";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { BetterStackOpContext } from "../sdk/protocol.ts";
import { syncAttachments } from "./attachments.ts";
import { type BudgetOf, budgetsFor, type WaitBudget } from "./budget.ts";
import { type CredentialsSpec, withCredentials } from "./connection.ts";
import {
  type Call,
  crud,
  type CrudRequirements,
  type InPlace,
  type ListCall,
  type Tagged,
} from "./crud.ts";
import { wrapOp } from "./ops.ts";
import { waitFor, type WaitPolicy } from "./wait.ts";

// ---------------------------------------------------------------------------
// Wait budgets
// ---------------------------------------------------------------------------

/** A wait budget (defaults for the live API); a `WaitBudgets` layer overrides it (`./budget.ts`). */
export const budget = (timeout: Duration.Input, interval: Duration.Input): WaitBudget => ({
  timeout,
  interval,
});

/** A wait policy with a budget. */
const policy = <A>(
  predicates: Pick<WaitPolicy<A>, "until" | "failWhen">,
  limits: WaitBudget,
): WaitPolicy<A> => ({ ...predicates, timeout: limits.timeout, interval: limits.interval });

// ---------------------------------------------------------------------------
// Statuses
// ---------------------------------------------------------------------------

/** Anything with the Cloud API's `status` member. */
export interface HasStatus {
  readonly status?: string | undefined;
  readonly statusMessage?: string | null | undefined;
}

/** Catalog `goneWhen`: a deleted object keeps answering `destroyed` for a while. */
export const destroyed = (state: HasStatus): boolean => state.status === "destroyed";

/** The statuses a managed service never recovers from by itself (catalog `waits.*.failure`). */
const FAILED = ["failed", "destroyed", "degraded"] as const;

/**
 * Catalog `waits.create`: until `ready` (`running`, `active`), failing fast
 * on any of `failing`. A `destroyed` object reads as gone (`goneWhen`), so a
 * create that ends destroyed runs into the timeout rather than failing fast.
 */
export const readyWait = <A extends HasStatus>(
  ready: string,
  failing: ReadonlyArray<string>,
  limits: WaitBudget,
): WaitPolicy<A> =>
  policy<A>(
    {
      until: (state) => state?.status === ready,
      failWhen: (state) => failing.includes(state.status ?? ""),
    },
    limits,
  );

/**
 * After an in-place sync (or when adopting an object that is still busy):
 * until the object is out of its transitional states. `degraded` counts as
 * settled here, so a metadata change to a working-but-degraded instance
 * doesn't fail; `failed` fails.
 */
export const settledWait = <A extends HasStatus>(limits: WaitBudget): WaitPolicy<A> =>
  policy<A>(
    {
      until: (state) => state?.status === "running" || state?.status === "degraded",
      failWhen: (state) => state.status === "failed",
    },
    limits,
  );

/** After a delete: until the object is gone (a 404, or `destroyed` through `goneWhen`). */
export const goneWait = <A>(limits: WaitBudget): WaitPolicy<A> =>
  policy<A>({ until: (state) => state === undefined }, limits);

// ---------------------------------------------------------------------------
// In-place actions
// ---------------------------------------------------------------------------

/** The members every managed-service attribute set carries to address the object. */
export interface Addressed {
  readonly id: string;
  readonly availabilityZone: string;
}

type Op<A = unknown> = Effect.Effect<A, Tagged, BetterStackOpContext>;

/**
 * A value changed through its own action endpoint (`rescale_*` for `type`,
 * `upgrade_*` for `engineVersion` / `version`), then waited for (catalog
 * `inPlaceOperations[].wait`): done when the object is `running` with
 * `field` equal to the requested value; failed when it is `failed`,
 * `destroyed` or `degraded`, or back to `running` on the previous value after
 * the change started (the API's way of saying "didn't complete", with a
 * `statusMessage`), or `running` with a `statusMessage` that says so, whatever
 * the value (as the Terraform provider checks a rescale). The value also goes in the create body (`onCreate`).
 */
export const settledAction = <Attrs extends Addressed, Res extends HasStatus>(spec: {
  /** The member the action changes on the object, e.g. `type`. */
  readonly field: keyof Res & keyof Attrs & string;
  /** Run the action, e.g. `rescaleClickhouse({ id, availabilityZone, type })`. */
  readonly run: (attrs: Attrs, value: string) => Op;
  /** Read the object as the API answers it (no `goneWhen`), `NotFound` failing typed. */
  readonly read: (attrs: Attrs) => Op<Res>;
  readonly resourceType: string;
  readonly limits: WaitBudget;
}): InPlace<Attrs> => ({
  onCreate: true,
  set: (attrs, value: string) =>
    Effect.gen(function* () {
      const before = attrs[spec.field] as unknown;
      // `previous` comes from the props; the live object may already be there.
      if (before === value) return;
      yield* spec.run(attrs, value);
      // Whether the object has left `running` since the action: before that,
      // `running` on the old value only means the change hasn't started.
      let started = false;
      const told = (attrs as HasStatus).statusMessage;
      const incomplete = (state: Res) =>
        /did not complete|could not be completed/.test(state.statusMessage ?? "") &&
        // The same words as before the action can be about an earlier one.
        (started || state.statusMessage !== told);
      yield* waitFor(
        Effect.catchIf(
          spec.read(attrs),
          (error) => error._tag === "NotFound",
          () => Effect.succeed(undefined),
        ),
        policy<Res>(
          {
            until: (state) =>
              state?.status === "running" && state[spec.field] === value && !incomplete(state),
            failWhen: (state) => {
              if (state.status !== "running") started = true;
              if ((FAILED as ReadonlyArray<string>).includes(state.status ?? "")) return true;
              if (state.status === "running" && incomplete(state)) return true;
              return (
                state.status === "running" &&
                (state[spec.field] as unknown) === before &&
                (started || (state.statusMessage ?? "") !== "")
              );
            },
          },
          spec.limits,
        ),
        { resourceType: spec.resourceType, phase: spec.field },
      );
    }),
});

/**
 * A list of attached ids (`networkIds`, `firewallIds`) synced one item at a
 * time through `add`/`remove` action endpoints; sent in the create body.
 *
 * A value sync (`set`), not an item sync: `crud` runs it only when the prop
 * is in the config, so removing `networkIds`/`firewallIds` from the config
 * keeps what is attached (catalog `keptOnRemovalFields`), and `[]` detaches
 * everything. Detaches run before attaches (`syncAttachments`), so swapping
 * the single allowed firewall never asks for two; a detach of something
 * already gone (`NotFound`) is done.
 *
 * `needsWorkers` (a Kubernetes cluster): the API applies an attachment only
 * to an object that has workers. Without workers it answers the attach `202`
 * and drops it (a create drops the lists too), and reads the lists back
 * empty (observed live, 2026-12-01). So: while `ready(attrs)` is false, an
 * attachment that isn't already in place fails with the typed error
 * `refuse` builds, never a silent drop (a detach is still sent; the previous
 * config stands for what is attached); once it is ready, the live lists are
 * the truth, and after a change the sync waits (bounded, `limits`) until the
 * live list equals the config: the API applies it some seconds after the
 * `202`.
 */
export const attachments = <Attrs>(spec: {
  readonly field: keyof Attrs & string;
  readonly add: (attrs: Attrs, item: string) => Op;
  readonly remove: (attrs: Attrs, item: string) => Op;
  readonly needsWorkers?: AttachmentsNeedWorkers<Attrs> & {
    /** Read the object (to wait for the change), `NotFound` failing typed. */
    readonly read: (attrs: Attrs) => Op<Record<string, unknown>>;
    readonly limits: WaitBudget;
    readonly resourceType: string;
  };
}): InPlace<Attrs> => ({
  // In the create body; with `needsWorkers`, the wrapped create refuses a non-empty list.
  onCreate: true,
  set: (attrs, value: ReadonlyArray<string> | undefined, previous: unknown) => {
    const live = attrs[spec.field] as ReadonlyArray<string> | undefined;
    const before = previous as ReadonlyArray<string> | undefined;
    const desired = (value ?? []).map(String);
    const sync = (current: ReadonlyArray<string> | undefined) =>
      syncAttachments<Tagged>({
        current,
        desired,
        attach: (item) => spec.add(attrs, item),
        detach: (item) => spec.remove(attrs, item),
      });
    const gate = spec.needsWorkers;
    if (gate === undefined) return sync(live ?? before);
    if (!gate.ready(attrs)) {
      const kept = (before ?? []).map(String);
      const missing = desired.filter((id) => !kept.includes(id));
      return missing.length > 0
        ? Effect.fail(gate.refuse(attrs as Attrs | undefined, spec.field, missing))
        : sync(kept);
    }
    const sameSet = (list: unknown) =>
      Array.isArray(list) &&
      list.length === desired.length &&
      list.every((id) => desired.includes(String(id)));
    return Effect.andThen(
      sync(live ?? before),
      waitFor(
        gate.read(attrs),
        policy<Record<string, unknown>>(
          { until: (state) => state !== undefined && sameSet(state[spec.field]) },
          gate.limits,
        ),
        { resourceType: gate.resourceType, phase: spec.field },
      ),
    );
  },
});

/**
 * An object that applies networks and firewalls only while it has workers (a
 * Kubernetes cluster): see {@link attachments}.
 */
export interface AttachmentsNeedWorkers<Attrs> {
  /** Whether the object applies an attachment now (a cluster with a ready worker). */
  readonly ready: (attrs: Attrs) => boolean;
  /**
   * The typed error for attachments asked for while it doesn't: on create
   * (`attrs` `undefined`, nothing is created) or on an update.
   */
  readonly refuse: (attrs: Attrs | undefined, field: string, ids: ReadonlyArray<string>) => Tagged;
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

/**
 * A list operation without pagination (`{ data: [...] }` in one response) as
 * the `ListCall` `crud` expects, optionally keeping only some items.
 */
export const unpaginated = <Item, E extends Tagged>(
  op: Call<{ readonly data?: ReadonlyArray<Item> | undefined }, E>,
  keep: (item: Item) => boolean = () => true,
): ListCall<Item, E> => ({
  input: op.input,
  items: (input) =>
    Stream.fromIterableEffect(Effect.map(op(input), (page) => (page.data ?? []).filter(keep))),
});

/** A paginated list operation, keeping only some items (e.g. not the `default` Kafka user). */
export const filtered = <Item, E extends Tagged>(
  op: ListCall<Item, E>,
  keep: (item: Item) => boolean,
): ListCall<Item, E> => ({
  input: op.input,
  items: (input) => op.items(input).pipe(Stream.filter(keep)),
});

/**
 * The parents a child collection lives under, as the path member that
 * addresses them (`{ kafkaId }`), for `crud`'s `list.parents`. Destroyed
 * parents are skipped: their children are gone.
 */
export const parentsOf = <Item extends HasStatus & { readonly id?: unknown }, E extends Tagged>(
  list: ListCall<Item, E>,
  member: string,
): Effect.Effect<ReadonlyArray<Record<string, unknown>>, E, BetterStackOpContext> =>
  Effect.map(Stream.runCollect(list.items({})), (items) =>
    Array.from(items)
      .filter((item) => !destroyed(item))
      .map((item) => ({ [member]: String(item.id) })),
  );

// ---------------------------------------------------------------------------
// The engines
// ---------------------------------------------------------------------------

/** A managed service as the API answers it: an `unknown`-typed id, a name and a status. */
export interface EngineObject extends HasStatus {
  readonly id?: unknown;
  readonly name?: string | undefined;
}

/** The provider spec of a managed service with networks, firewalls and settled actions. */
export interface EngineSpec<
  Attrs extends Addressed,
  Res extends EngineObject,
  _E extends Tagged = Tagged,
> {
  readonly ops: {
    // Each operation has its own error union (the Cloud docs list codes per operation), so the
    // spec takes any typed error; resources branch on tags through `crud`'s options.
    readonly create: Call<Res, Tagged>;
    readonly read: Call<Res, Tagged>;
    readonly update: Call<unknown, Tagged>;
    readonly delete: Call<unknown, Tagged>;
    readonly list: ListCall<Res, Tagged>;
  };
  /** The connection details and other members derived from the response. */
  readonly derive: (response: Res) => Record<string, unknown>;
  /** Value changes that run as their own action (`type` → rescale, `engineVersion` → upgrade). */
  readonly actions: Partial<
    Record<keyof Res & keyof Attrs & string, (attrs: Attrs, value: string) => Op>
  >;
  /** `add_<x>_network` / `remove_<x>_network`. */
  readonly networks: {
    readonly add: (attrs: Attrs, networkId: string) => Op;
    readonly remove: (attrs: Attrs, networkId: string) => Op;
  };
  /** `add_<x>_firewall` / `remove_<x>_firewall`. */
  readonly firewalls: {
    readonly add: (attrs: Attrs, firewallId: string) => Op;
    readonly remove: (attrs: Attrs, firewallId: string) => Op;
  };
  /**
   * Networks and firewalls apply only while the object has workers (a
   * Kubernetes cluster): refuse them, typed, while it has none, and wait for
   * them once it has (see {@link attachments}). A create with either list
   * non-empty fails with `refuse` before anything is created.
   */
  readonly attachmentsNeedWorkers?: AttachmentsNeedWorkers<Attrs>;
  /** Budgets: until ready after create, for each action, until gone after delete. */
  readonly limits: {
    readonly create: WaitBudget;
    readonly action: WaitBudget;
    readonly delete: WaitBudget;
  };
  readonly stables: ReadonlyArray<string>;
  /** `crud`'s `lookup` (a natural key such as `name`), passed through. */
  readonly lookup?: { readonly match?: (lookup: any, item: Res) => boolean };
  /** The credentials endpoint (`credentials_<x>`, `kubeconfig_<x>`), merged into the attributes. */
  readonly credentials: CredentialsSpec<Attrs, any>;
}

/**
 * The `crud` provider of a managed service (ClickHouse, Kafka, Kubernetes
 * cluster): generated `name`; a replace that keeps an explicit name deletes
 * first and waits until the old object is `destroyed` (names are unique
 * among the organization's objects that aren't `failed` or `destroyed`);
 * create waits until `running`; actions and attachments as above; adoption
 * of an object with the same explicit name.
 */
export const engineProvider = <R extends ResourceLike, Res extends EngineObject, E extends Tagged>(
  resource: ResourceClassLike<R>,
  spec: EngineSpec<R["Attributes"] & Addressed, Res, E>,
): Layer.Layer<Provider<R>, never, CrudRequirements> =>
  Layer.unwrap(
    Effect.map(budgetsFor(resource.Type), (budgetOf) => engineCrud(resource, spec, budgetOf)),
  );

const engineCrud = <R extends ResourceLike, Res extends EngineObject, E extends Tagged>(
  resource: ResourceClassLike<R>,
  spec: EngineSpec<R["Attributes"] & Addressed, Res, E>,
  budgetOf: BudgetOf,
): Layer.Layer<Provider<R>, never, CrudRequirements> => {
  type Attrs = R["Attributes"] & Addressed;
  const gate = (field: string) =>
    spec.attachmentsNeedWorkers === undefined
      ? undefined
      : {
          ...spec.attachmentsNeedWorkers,
          read: (attrs: Attrs) =>
            spec.ops.read({ id: attrs.id, availabilityZone: attrs.availabilityZone }) as Op<
              Record<string, unknown>
            >,
          limits: budgetOf(field, ATTACH_WAIT),
          resourceType: resource.Type,
        };
  const inPlace: Record<string, InPlace<Attrs>> = {
    networkIds: attachments<Attrs>({
      ...spec.networks,
      field: "networkIds" as keyof Attrs & string,
      needsWorkers: gate("networkIds"),
    }),
    // At most one firewall: the sync detaches the old one before attaching the new one.
    firewallIds: attachments<Attrs>({
      ...spec.firewalls,
      field: "firewallIds" as keyof Attrs & string,
      needsWorkers: gate("firewallIds"),
    }),
  };
  for (const [field, run] of Object.entries(spec.actions)) {
    inPlace[field] = settledAction<Attrs, Res>({
      field: field as keyof Res & keyof Attrs & string,
      run: run as (attrs: Attrs, value: string) => Op,
      read: (attrs) => spec.ops.read({ id: attrs.id, availabilityZone: attrs.availabilityZone }),
      resourceType: resource.Type,
      limits: budgetOf(field, spec.limits.action),
    });
  }
  const needsWorkers = spec.attachmentsNeedWorkers;
  // A new object has no workers: the API would drop the lists, so refuse them before creating.
  const create =
    needsWorkers === undefined
      ? spec.ops.create
      : wrapOp(spec.ops.create, (input: Record<string, unknown>) => {
          for (const field of ["networkIds", "firewallIds"]) {
            const ids = input[field];
            if (Array.isArray(ids) && ids.length > 0) {
              return Effect.fail(needsWorkers.refuse(undefined, field, ids.map(String)));
            }
          }
          return spec.ops.create(input);
        });
  return withCredentials(
    resource,
    engineInstance(resource, { ...spec, ops: { ...spec.ops, create } }, inPlace),
    spec.credentials,
  );
};

/** How long an attachment may take to show once a worker can take it (observed: seconds). */
const ATTACH_WAIT = budget("10 minutes", "5 seconds");

/** The object itself, without its credentials. */
const engineInstance = <R extends ResourceLike, Res extends EngineObject, E extends Tagged>(
  resource: ResourceClassLike<R>,
  spec: EngineSpec<R["Attributes"] & Addressed, Res, E>,
  inPlace: Record<string, InPlace<R["Attributes"] & Addressed>>,
): Layer.Layer<Provider<R>, never, CrudRequirements> => {
  type Attrs = R["Attributes"] & Addressed;
  return crud(resource, {
    ops: spec.ops,
    key: (attrs) => ({ id: (attrs as Attrs).id }),
    // The spec leaves the wire type of `id` open (`unknown`); attributes carry it as a string.
    toAttributes: (response): Record<string, unknown> => ({
      ...(response as Record<string, unknown>),
      id: String(response.id),
      ...spec.derive(response),
    }),
    physicalName: { prop: "name" as never },
    // An explicit name must be free (the old object `destroyed`) before the replacement takes it.
    deleteFirst: (news, olds) => {
      const next = (news as { name?: string }).name;
      return next !== undefined && next === (olds as { name?: string }).name;
    },
    inPlace: inPlace as never,
    goneWhen: destroyed,
    // Ownership: an `alchemy` marker in `metadata` (`./ownership.ts`).
    owner: { metadata: "metadata" as never },
    wait: {
      create: readyWait<Res>("running", FAILED, spec.limits.create),
      update: settledWait<Res>(spec.limits.action),
      delete: goneWait<Res>(spec.limits.delete),
    },
    // Names are unique in the organization (among objects not failed or destroyed).
    adoptBy: {
      match: (props) => {
        const wanted = (props as { name?: string }).name;
        return wanted === undefined
          ? undefined
          : (item: Res) => item.name === wanted && !destroyed(item);
      },
    },
    stables: spec.stables,
    ...(spec.lookup === undefined ? {} : { lookup: spec.lookup }),
  });
};

/** `https://host:port`, or `undefined` while either is unknown. */
export const httpsUrl = (
  host: string | null | undefined,
  port: number | null | undefined,
): string | undefined =>
  host === undefined || host === null || host === "" || port === undefined || port === null
    ? undefined
    : `https://${host}:${port}`;
