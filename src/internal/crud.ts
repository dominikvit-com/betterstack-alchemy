import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
/**
 * `crud` — the shared provider for Better Stack resources that are "the same
 * reconcile over five SDK operations" (create, get, update, delete, list).
 *
 * It follows the Reconciler doctrine (observe → ensure → sync) and needs no
 * per-field code in the common case: which members a request takes is read
 * from the SDK operation's generated input schema, props are sent as they
 * are (the SDK is flat camelCase, secrets `Redacted`), and the response
 * becomes the attributes. A resource only declares what differs.
 *
 * Derived from the schemas (nothing to declare):
 * - create body = props ∩ create members; update body = props ∩ update members.
 * - replace-on fields = create members − update members − `inPlace` −
 *   `ignoreChanges`, plus `teamId` / `availabilityZone` (the scope).
 * - update-only fields = update members − create members: sent by an update
 *   right after create.
 * - write-only fields: whatever the response omits is compared against the
 *   previous props instead of the observed object, so it never drifts.
 *
 * A resource that does not fit writes its provider by hand with the smaller
 * helpers (`fields.ts`, `scope.ts`, `wait.ts`), not by bending this one.
 */
import type { ResourceClassLike, ResourceLike } from "alchemy/Resource";
import type { Stack } from "alchemy/Stack";
import type { Stage } from "alchemy/Stage";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import type { BetterStackOpContext } from "../sdk/protocol.ts";
import { Retry } from "../sdk/retry.ts";
import * as DeployRetry from "./DeployRetry.ts";
import { isGone, orUndefined } from "./gone.ts";

/** What a `crud` provider layer needs: the SDK context, plus the stack and stage for generated names. */
export type CrudRequirements = BetterStackOpContext | Stack | Stage;
import { budgetsFor, explicitBudgetFor } from "./budget.ts";
import { AmbiguousLookup, TakeOverTargetNotFound } from "./errors.ts";
import { type HasInputSchema, membersOf, omit, pick, same, subsetMatches } from "./fields.ts";
import {
  belongsTo,
  generationOf,
  isAlchemyOwned,
  markerOf,
  ownerOf,
  withOwner,
  withoutOwner,
} from "./ownership.ts";
import { resolveScope, type Scope } from "./scope.ts";
import { waitFor, type WaitPolicy } from "./wait.ts";

/** Any SDK error: every one carries a `_tag`. */
export type Tagged = { readonly _tag: string };

/** An SDK operation, as `crud` calls it. Every generated operation is one. */
export interface Call<O, E extends Tagged> extends HasInputSchema {
  (input: any): Effect.Effect<O, E, BetterStackOpContext>;
}

/** A paginated SDK list operation (`.items` streams every item of every page). */
export interface ListCall<O, E extends Tagged> extends HasInputSchema {
  readonly items: (input: any) => Stream.Stream<O, E, BetterStackOpContext>;
}

/** How a prop that has its own action endpoints (attach/detach, rescale) is synced. */
export type InPlace<Attrs> =
  | {
      /** The prop is a list; `add`/`remove` get the items that changed. */
      readonly items: true;
      readonly add?: (
        attrs: Attrs,
        items: ReadonlyArray<any>,
      ) => Effect.Effect<unknown, Tagged, BetterStackOpContext>;
      readonly remove?: (
        attrs: Attrs,
        items: ReadonlyArray<any>,
      ) => Effect.Effect<unknown, Tagged, BetterStackOpContext>;
      /** Also send the prop in the create body (then no action runs on create). */
      readonly onCreate?: boolean;
      /** Wait after the action, e.g. until a rescale settles. */
      readonly wait?: WaitPolicy<any>;
    }
  | {
      /** The prop is a value; `set` gets the new and the previous value. */
      readonly items?: false;
      readonly set: (
        attrs: Attrs,
        value: any,
        previous: any,
      ) => Effect.Effect<unknown, Tagged, BetterStackOpContext>;
      /**
       * Whether the config's value is already in place. Default: against the live value
       * where the API answers it ({@link subsetMatches}), else the previous props. Give
       * one when the live value is not comparable: the API adds to it (built-in variables)
       * or keeps more than was sent (connections the other side declared).
       */
      readonly matches?: (desired: any, live: any, previous: any) => boolean;
      readonly onCreate?: boolean;
      readonly wait?: WaitPolicy<any>;
    };

/**
 * `E` is every error the operations can fail with. Each operation has its own error union (the
 * Cloud docs list error codes per operation), so they are inferred separately (`EC` ... `EL`)
 * and `E` is their union.
 */
export interface CrudSpec<
  Props,
  Attrs,
  Lookup,
  Res,
  E extends Tagged,
  EC extends Tagged = E,
  ER extends Tagged = E,
  EU extends Tagged = E,
  ED extends Tagged = E,
  EL extends Tagged = E,
> {
  /** The SDK operations. `create`/`delete` may be absent for take-over resources (`adopt`). */
  readonly ops: {
    readonly create?: Call<Res, EC>;
    readonly read?: Call<Res, ER>;
    readonly update?: Call<unknown, EU>;
    readonly delete?: Call<unknown, ED>;
    readonly list?: ListCall<Res, EL>;
  };
  /** The members that address an existing object, from its attributes: `{ id }`, `{ slug }`, `{ sourceId, id }`. */
  readonly key: (attrs: Attrs) => Record<string, unknown>;
  /** Response → attributes. Default: the response itself (plus `echo` props and the zone). */
  readonly toAttributes?: (response: Res, props: Props | undefined) => Record<string, unknown>;
  /** A naming prop generated with `createPhysicalName` when omitted (e.g. `name`, `slug`). */
  readonly physicalName?: {
    readonly prop: keyof Props & string;
    readonly maxLength?: number;
    readonly lowercase?: boolean;
  };
  /** Extra props whose change replaces the resource (beyond the derived ones). */
  readonly replaceOn?: ReadonlyArray<keyof Props & string>;
  /** Create-only props whose change is accepted without a replace (Terraform's createOnlyNoReplace). */
  readonly ignoreChanges?: ReadonlyArray<keyof Props & string>;
  /** Replace by deleting first (a unique name the new object must reuse). */
  readonly deleteFirst?: (news: Props, olds: Props) => boolean;
  /** Props the API never returns that the attributes keep (e.g. `serverIds`). */
  readonly echo?: ReadonlyArray<keyof Props & string>;
  /**
   * How `reconcile` compares a prop with the live object, per prop. `"subset"`:
   * only the members the config declares must match (settings the API merges on
   * update, nested objects/lists it answers with extra members such as ids and
   * timestamps); members the response omits (write-only) compare against the
   * previous props. Default: the whole value must match.
   */
  readonly compare?: { readonly [K in keyof Props & string]?: "subset" };
  /** Props removed from the config that must be cleared with `null` on update. */
  readonly nullOnRemove?: ReadonlyArray<keyof Props & string>;
  /** Props the API takes only together with another one: `{ sourceType: "sourceId" }`. */
  readonly sentWith?: { readonly [K in keyof Props & string]?: keyof Props & string };
  /** Props synced through action endpoints instead of the update body. */
  readonly inPlace?: { readonly [K in keyof Props & string]?: InPlace<Attrs> };
  /** An object that still answers but is gone (a server with `status: "destroyed"`). */
  readonly goneWhen?: (response: Res) => boolean;
  /** Waits after a write, polled through `read` (Cloud resources that provision asynchronously). */
  readonly wait?: {
    readonly create?: WaitPolicy<Res>;
    readonly update?: WaitPolicy<Res>;
    /** After delete, until gone (`until` defaults to "gone"). */
    readonly delete?: Partial<WaitPolicy<Res>>;
  };
  /** Retry a failed create (a name still reserved after a delete). Bounded by `timeout`. */
  readonly retryCreate?: {
    /** `props` are the props as declared (before generated names are filled in). */
    readonly while: (
      error: E,
      props: Props,
    ) => boolean | Effect.Effect<boolean, never, BetterStackOpContext>;
    readonly timeout?: Duration.Input;
    readonly interval?: Duration.Input;
  };
  /** Runs before delete: detach dependents, release attachments. */
  readonly beforeDelete?: (attrs: Attrs) => Effect.Effect<unknown, Tagged, BetterStackOpContext>;
  /** Retry a failed delete on typed retryable errors (a resource still in use). Bounded. */
  readonly retryDelete?: {
    readonly while: (error: E) => boolean;
    readonly timeout?: Duration.Input;
    readonly interval?: Duration.Input;
  };
  /** Read through the list when there is no get operation. */
  readonly readViaList?: {
    readonly input: (attrs: Attrs) => Record<string, unknown>;
    readonly match: (item: Res, attrs: Attrs) => boolean;
  };
  /** `list` (for `alchemy nuke`): `false` when the API cannot enumerate it; `parents` enumerates children per parent. */
  readonly list?:
    | false
    | {
        readonly input?: Record<string, unknown>;
        readonly parents?: Effect.Effect<
          ReadonlyArray<Record<string, unknown>>,
          Tagged,
          BetterStackOpContext
        >;
      };
  /** `lookup`: by key (default `{ id }`), or by matching list items on a natural key. */
  readonly lookup?: {
    readonly key?: (lookup: Lookup) => Record<string, unknown>;
    readonly match?: (lookup: Lookup, item: Res) => boolean;
  };
  /** Take-over resources with no create (an integration that always exists): the object to manage, from the props. */
  readonly takeOver?: (props: Props) => Record<string, unknown>;
  /**
   * Find an existing object for props that have no state yet (adoption with
   * `--adopt`): by key (an explicit unique name), or by matching list items.
   * Return `undefined` when the props don't identify one (e.g. a generated
   * name). A found object is reported `Unowned`, so it is only taken over
   * with `--adopt`.
   */
  readonly adoptBy?: {
    readonly key?: (props: Props) => Record<string, unknown> | undefined;
    readonly match?: (props: Props) => ((item: Res) => boolean) | undefined;
  };
  /**
   * How the objects this stack created are recognised (`./ownership.ts`):
   * `{ metadata: "metadata" }` stamps an `alchemy` marker into that string-map
   * prop (Cloud resources with `metadata`); `"name"` treats an object carrying
   * the generated `physicalName` as ours (Cloud resources without metadata).
   * A create whose state was never saved (a failed wait, a crash) is then
   * found and converged by the next deploy instead of duplicated, and with
   * `metadata`, `list` returns only Alchemy-created objects.
   */
  readonly owner?: { readonly metadata: keyof Props & string } | "name";
  readonly stables?: ReadonlyArray<string>;
  readonly nuke?: {
    readonly singleton?: boolean;
    readonly skip?: boolean;
    readonly dependsOn?: readonly string[];
  };
}

const SCOPE_MEMBERS = ["teamId", "availabilityZone"] as const;

/**
 * Objects this process created whose create did not finish (a later step failed: a
 * post-create update, an in-place action, a wait), by `<type>|<fqn>|<instanceId>`. The engine
 * has no checkpoint for a provider's partial result, so a retry in the same process (a
 * second deploy, a dev loop) reads the object by its key instead of trusting a list that
 * may still lag behind the create. Cleared when the create finishes.
 */
const unfinishedCreates = new Map<string, Record<string, unknown>>();

/** @internal Tests only: forget {@link unfinishedCreates}, as a new process would. */
export const forgetUnfinishedCreates = (): void => unfinishedCreates.clear();

/** The attribute names `key` reads, found by calling it on a recording proxy. */
const keyMembersOf = (key: (attrs: unknown) => Record<string, unknown>): ReadonlyArray<string> => {
  const read = new Set<string>();
  const recorder = new Proxy(
    {},
    {
      get: (_, name) => {
        if (typeof name === "string") read.add(name);
        return "";
      },
    },
  );
  try {
    key(recorder);
  } catch {
    // A key that computes something from its members: what it read so far is enough.
  }
  return [...read];
};

/** Build the provider layer of a resource from its SDK operations. */
export const crud = <
  R extends ResourceLike,
  Res extends object,
  EC extends Tagged = never,
  ER extends Tagged = never,
  EU extends Tagged = never,
  ED extends Tagged = never,
  EL extends Tagged = never,
>(
  resource: ResourceClassLike<R>,
  spec: CrudSpec<
    R["Props"],
    R["Attributes"],
    R["Lookup"],
    Res,
    EC | ER | EU | ED | EL,
    EC,
    ER,
    EU,
    ED,
    EL
  >,
): Layer.Layer<Provider.Provider<R>, never, CrudRequirements> => {
  /** Every error the operations can fail with. */
  type E = EC | ER | EU | ED | EL;
  return Provider.effect(
    resource,
    Effect.gen(function* () {
      type Props = R["Props"];
      type Attrs = R["Attributes"];
      const type = resource.Type;
      const { ops } = spec;
      const createMembers = ops.create ? membersOf(ops.create) : new Set<string>();
      const updateMembers = ops.update ? membersOf(ops.update) : new Set<string>();
      const anyOp = ops.read ?? ops.create ?? ops.update ?? ops.delete;
      const cloud = anyOp !== undefined && membersOf(anyOp).has("availabilityZone");
      const inPlace = (spec.inPlace ?? {}) as Record<string, InPlace<Attrs> | undefined>;
      const inPlaceKeys = Object.keys(inPlace);
      const ignored = new Set<string>(spec.ignoreChanges ?? []);
      // Wait/retry budgets: the resource's defaults, overridden per phase by a `WaitBudgets` layer.
      const budgetOf = yield* budgetsFor(type);
      // Opt-in (`"<type>:recover"` or `"*:recover"`): how long a lookup of an interrupted
      // create keeps looking while lists lag. Off by default: the engine reads before every
      // create, so a default would delay every create that finds nothing.
      const recoverBudget = yield* explicitBudgetFor(type, "recover");
      const budgeted = <
        P extends { readonly timeout?: Duration.Input; readonly interval?: Duration.Input },
      >(
        phase: string,
        policy: P,
      ): P => ({
        ...policy,
        ...budgetOf(phase, {
          timeout: policy.timeout ?? "10 minutes",
          interval: policy.interval ?? "5 seconds",
        }),
      });

      /** Props whose change replaces the resource. */
      // The attributes `key` reads: the object's identity (`id`, `slug`, a parent's id).
      const keyMembers = keyMembersOf(spec.key as (attrs: unknown) => Record<string, unknown>);
      const replaceKeys = new Set<string>([
        // A key member the props carry (a parent id, a slug) addresses the object: changing
        // it is another object, even when it is also a path member of the update.
        ...keyMembers.filter((key) => createMembers.has(key) && !ignored.has(key)),
        ...[...createMembers].filter(
          // Without an update operation (catalog `noUpdate`) every create member replaces.
          (key) => !updateMembers.has(key) && !inPlaceKeys.includes(key) && !ignored.has(key),
        ),
        ...(spec.replaceOn ?? []),
        ...SCOPE_MEMBERS,
      ]);
      /** Props that default (scope from credentials, generated names): omitting one is no change. */
      const defaulted = new Set<string>([
        ...SCOPE_MEMBERS,
        ...(spec.physicalName ? [spec.physicalName.prop] : []),
      ]);
      const updateOnly = [...updateMembers].filter(
        (key) => !createMembers.has(key) && !SCOPE_MEMBERS.includes(key as never),
      );

      /** The input that addresses `attrs` for `op`: its key plus its scope. */
      const address = (op: HasInputSchema, attrs: Attrs, scope: Scope) =>
        pick({ ...scope, ...spec.key(attrs) }, membersOf(op));

      const metadataProp =
        typeof spec.owner === "object" ? (spec.owner.metadata as string) : undefined;
      /**
       * Objects are recognised by their generated name: `owner: "name"`, and by default every
       * resource with a `physicalName` and a list operation (names end in the resource
       * instance's random suffix, so a generated name is this instance's alone).
       */
      const byName =
        spec.physicalName !== undefined &&
        ops.list !== undefined &&
        (spec.owner === "name" || spec.owner === undefined);
      const namePropOf = spec.physicalName?.prop as string | undefined;
      /** The name `physicalName` generates for logical id `id` in instance `instanceId`. */
      const generateName = (id: string, instanceId: string) =>
        Effect.map(
          createPhysicalName({
            id,
            instanceId,
            maxLength: spec.physicalName?.maxLength ?? 64,
            lowercase: spec.physicalName?.lowercase ?? false,
          }),
          (name) => name.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ""),
        );
      const toAttrs = (response: Res, props: Props | undefined, scope: Scope): Attrs => {
        const attrs = (spec.toAttributes ? spec.toAttributes(response, props) : response) as Record<
          string,
          unknown
        >;
        return {
          ...attrs,
          ...(metadataProp !== undefined && metadataProp in attrs
            ? { [metadataProp]: withoutOwner(attrs[metadataProp]) }
            : {}),
          ...pick(props as Record<string, unknown> | undefined, spec.echo ?? []),
          ...(cloud ? { availabilityZone: scope.availabilityZone } : {}),
        } as Attrs;
      };

      /**
       * The object a marker names (`owner: { metadata }`), if any: `exact` one generation's
       * marker, else any generation of the logical resource `marker` names.
       */
      const findOwned = (
        marker: string,
        exact: boolean,
        scope: Scope,
        parent: Record<string, unknown> | undefined,
        except?: Attrs,
      ): Effect.Effect<Res | undefined, E | AmbiguousLookup, BetterStackOpContext> =>
        metadataProp === undefined
          ? Effect.succeed(undefined)
          : findUnique(
              { ...scope, ...pick(parent, keyMembers) },
              (item) => {
                const found = markerOf((item as Record<string, unknown>)[metadataProp]);
                if (!(exact ? found === marker : belongsTo(found, marker))) return false;
                // Never the generation a replacement replaces.
                return (
                  except === undefined ||
                  !same(spec.key(except), spec.key(toAttrs(item, undefined, scope)))
                );
              },
              { owner: marker },
            );

      /** The object carrying the generated `name` (under the props' parent), if any. */
      const findByName = (
        name: string,
        scope: Scope,
        parent: Record<string, unknown> | undefined,
        except?: Attrs,
      ): Effect.Effect<Res | undefined, E | AmbiguousLookup, BetterStackOpContext> =>
        namePropOf === undefined
          ? Effect.succeed(undefined)
          : findUnique(
              { ...scope, ...pick(parent, keyMembers) },
              (item) =>
                (item as Record<string, unknown>)[namePropOf] === name &&
                (except === undefined ||
                  !same(spec.key(except), spec.key(toAttrs(item, undefined, scope)))),
              { [namePropOf]: name },
            );

      /** Observe: the live object behind `attrs`, `undefined` when gone. */
      const observe = (
        attrs: Attrs,
        scope: Scope,
      ): Effect.Effect<Res | undefined, E, BetterStackOpContext> => {
        const found: Effect.Effect<Res | undefined, E, BetterStackOpContext> = ops.read
          ? orUndefined(ops.read(address(ops.read, attrs, scope)))
          : spec.readViaList && ops.list
            ? ops.list
                .items(pick({ ...scope, ...spec.readViaList.input(attrs) }, membersOf(ops.list)))
                .pipe(
                  Stream.filter((item) => spec.readViaList!.match(item, attrs)),
                  Stream.runHead,
                  Effect.map((head) => (head._tag === "Some" ? head.value : undefined)),
                  orUndefined,
                )
            : Effect.die(new Error(`${type}: no read operation and no readViaList`));
        return Effect.map(found, (res) =>
          res !== undefined && spec.goneWhen?.(res) ? undefined : res,
        );
      };

      /**
       * The one listed object `accept` matches (gone ones excluded), `undefined` when none
       * does, a typed `AmbiguousLookup` when several do. `input` supplies the list's
       * members (scope, parent ids, filters the list takes).
       */
      const findUnique = (
        input: Record<string, unknown>,
        accept: (item: Res) => boolean,
        asked: Record<string, unknown>,
      ): Effect.Effect<Res | undefined, E | AmbiguousLookup, BetterStackOpContext> => {
        if (!ops.list) return Effect.succeed(undefined);
        return ops.list.items(pick(input, membersOf(ops.list))).pipe(
          Stream.filter((item) => !(spec.goneWhen?.(item) ?? false) && accept(item)),
          Stream.take(2),
          Stream.runCollect,
          Effect.flatMap((chunk) => {
            const items = Array.from(chunk);
            if (items.length <= 1) return Effect.succeed(items[0]);
            return Effect.fail(
              new AmbiguousLookup({
                message: `${type}: more than one object matches ${JSON.stringify(asked)}; look it up by its id`,
                type,
                lookup: asked,
                matches: items.length,
              }),
            );
          }),
        );
      };

      const waitOn = (
        phase: "create" | "update",
        attrs: Attrs,
        scope: Scope,
        policy: WaitPolicy<Res> | undefined,
      ) =>
        policy === undefined
          ? Effect.succeed(undefined)
          : waitFor(observe(attrs, scope), budgeted(phase, policy), { resourceType: type, phase });

      /** Sync the in-place props: run their actions for what changed. */
      const syncInPlace = Effect.fn(function* (
        attrs: Attrs,
        news: Record<string, unknown>,
        previous: Record<string, unknown> | undefined,
        scope: Scope,
        created: boolean,
        live?: Record<string, unknown>,
      ) {
        for (const key of inPlaceKeys) {
          const action = inPlace[key]!;
          if (created && action.onCreate) continue;
          const desired = news[key];
          // The live value when the API answers it (so drift is repaired), else the previous props.
          const observedItems =
            Array.isArray(live?.[key]) &&
            (live[key] as ReadonlyArray<unknown>).every((item) => typeof item !== "object")
              ? (live[key] as ReadonlyArray<unknown>)
              : undefined;
          const before = live?.[key] !== undefined ? live[key] : previous?.[key];
          if (action.items) {
            const want = (desired ?? []) as ReadonlyArray<unknown>;
            const had = (observedItems ?? previous?.[key] ?? []) as ReadonlyArray<unknown>;
            const added = want.filter((item) => !had.some((h) => same(h, item)));
            const removed =
              previous === undefined && observedItems === undefined
                ? []
                : had.filter((item) => !want.some((w) => same(w, item)));
            if (added.length > 0 && action.add) yield* action.add(attrs, added);
            if (removed.length > 0 && action.remove) yield* action.remove(attrs, removed);
            if ((added.length > 0 || removed.length > 0) && action.wait) {
              yield* waitFor(observe(attrs, scope), budgeted(key, action.wait), {
                resourceType: type,
                phase: key,
              });
            }
          } else if (
            desired !== undefined &&
            !(action.matches !== undefined
              ? action.matches(desired, live?.[key], previous?.[key])
              : // Against the live value where the API answers it: the members the config
                // declares must match (it may answer defaults or more), and members it
                // never returns (a secret key) compare against the previous props.
                live?.[key] !== undefined
                ? subsetMatches(desired, live[key], previous?.[key])
                : same(desired, previous?.[key]))
          ) {
            yield* action.set(attrs, desired, previous?.[key] ?? before);
            if (action.wait) {
              yield* waitFor(observe(attrs, scope), budgeted(key, action.wait), {
                resourceType: type,
                phase: key,
              });
            }
          }
        }
      });

      /**
       * Create, never sending the same create twice blindly: the SDK retries only what the
       * server refused before acting (throttling). After a `5xx`, a timeout or a lost
       * connection the create may have been applied, so `recover` (the marker or generated
       * name lookup) runs first; the create is sent again only when it finds nothing, and
       * not at all for an object `crud` could not recognise afterwards.
       */
      const create = (
        body: Record<string, unknown>,
        props: Props,
        recover:
          | Effect.Effect<Res | undefined, E | AmbiguousLookup, BetterStackOpContext>
          | undefined,
      ) => {
        const call = ops.create!(body).pipe(Effect.provideService(Retry, DeployRetry.createPolicy));
        const retry =
          spec.retryCreate === undefined
            ? undefined
            : budgeted("retryCreate", {
                timeout: "2 minutes",
                interval: "5 seconds",
                ...spec.retryCreate,
              });
        const interval = Duration.fromInputUnsafe(retry?.interval ?? "1 second");
        const times =
          retry === undefined
            ? 0
            : Math.ceil(
                Duration.toMillis(Duration.fromInputUnsafe(retry.timeout)) /
                  Math.max(1, Duration.toMillis(interval)),
              );
        const attempt = (
          left: number,
          resends: number,
        ): Effect.Effect<Res, E | AmbiguousLookup, BetterStackOpContext> =>
          Effect.catch(call, (error: E) => {
            if (DeployRetry.isTransient(error)) {
              // Maybe applied: look before sending it again.
              if (recover === undefined || resends >= DeployRetry.MAX_RETRIES) {
                return Effect.fail(error);
              }
              return Effect.flatMap(recover, (found) =>
                found !== undefined
                  ? Effect.succeed(found)
                  : Effect.andThen(
                      Effect.sleep(Duration.millis(Math.min(5_000, 250 * 2 ** resends))),
                      attempt(left, resends + 1),
                    ),
              );
            }
            if (retry === undefined || left <= 0) return Effect.fail(error);
            // Retried while the predicate (which may look something up) says so, within the budget.
            const decided = retry.while(error as never, props);
            return Effect.flatMap(
              Effect.isEffect(decided) ? decided : Effect.succeed(decided),
              (again) =>
                again
                  ? Effect.andThen(Effect.sleep(interval), attempt(left - 1, resends))
                  : Effect.fail(error),
            );
          });
        return attempt(times, 0);
      };

      return {
        // Key members never change in an update: consumers keep resolving them at plan time.
        // Cast: `stables` is typed as keys of the resource's attributes, which this generic
        // builder only knows as strings.
        stables: [...new Set([...keyMembers, ...(spec.stables ?? [])])] as any,
        nuke: spec.nuke,

        diff: Effect.fn(function* ({ news, olds, output }) {
          const next = (news ?? {}) as Record<string, unknown>;
          const prev = (olds ?? {}) as Record<string, unknown>;
          const out = (output ?? {}) as Record<string, unknown>;
          const replace = () => ({
            action: "replace" as const,
            deleteFirst: isResolved(news)
              ? (spec.deleteFirst?.(news as Props, olds as Props) ?? false)
              : false,
          });
          // Replace-keys first, each on its own: a resolved one that changed replaces; an
          // unresolved one replaces too. At plan time an upstream resource that is only
          // updated exposes its stable attributes (ids), and one that is created or replaced
          // in this deploy exposes nothing: an identity prop still unresolved here names an
          // object that is new in this deploy (a child moved to a parent created alongside).
          for (const key of replaceKeys) {
            const value = next[key];
            // Left out (now, or both times): a default, the server's or the credentials'.
            if (value === undefined && (defaulted.has(key) || prev[key] === undefined)) continue;
            if (!isResolved(value as never)) return replace();
            // A member the previous config left out compares against what the object has (the
            // server filled its default): writing that same value explicitly is no change.
            const before = prev[key] !== undefined ? prev[key] : out[key];
            if (!same(value, before)) return replace();
          }
          // Other props still unresolved: the engine compares them and plans an update.
          if (!isResolved(news)) return undefined;
          return same(next, prev) ? ({ action: "noop" } as const) : ({ action: "update" } as const);
        }),

        read: Effect.fn(function* ({ id, fqn, instanceId, olds, output, previous }) {
          if (
            output === undefined &&
            (olds === undefined ||
              (spec.adoptBy === undefined && metadataProp === undefined && !byName))
          ) {
            return undefined;
          }
          const scope = yield* resolveScope(cloud, type, olds as Record<string, unknown>, output);
          if (output === undefined) {
            // No state yet: the engine asks whether the props name an existing object.
            /**
             * A lookup of what this instance itself created (marker or generated name),
             * looked up again for a while when it finds nothing: lists can lag behind the
             * create a moment ago (the opt-in `recover` budget; one lookup without it).
             */
            const recovered = <A, E2, R>(lookup: Effect.Effect<A | undefined, E2, R>) => {
              const budget = recoverBudget;
              if (budget === undefined) return lookup;
              const interval = Duration.fromInputUnsafe(budget.interval);
              const deadline = Duration.toMillis(Duration.fromInputUnsafe(budget.timeout));
              const attempt = (started: number): Effect.Effect<A | undefined, E2, R> =>
                Effect.flatMap(lookup, (found) =>
                  found !== undefined
                    ? Effect.succeed(found)
                    : Effect.flatMap(Clock.currentTimeMillis, (now) =>
                        now - started >= deadline
                          ? Effect.succeed(undefined)
                          : Effect.andThen(Effect.sleep(interval), attempt(started)),
                      ),
                );
              return Effect.flatMap(Clock.currentTimeMillis, attempt);
            };
            const props = olds as Props;
            /** The generation being replaced is not the replacement: report nothing there. */
            const isPrevious = (attrs: Attrs) =>
              previous !== undefined && same(spec.key(previous), spec.key(attrs));
            // Created by this very process a moment ago: read it by its key.
            const unfinished = unfinishedCreates.get(`${type}|${fqn}|${instanceId}`);
            if (unfinished !== undefined) {
              const found = yield* observe(unfinished as Attrs, scope);
              if (found !== undefined) return toAttrs(found, props, scope);
            }
            const owner = metadataProp === undefined ? undefined : yield* ownerOf(fqn);
            if (owner !== undefined) {
              // Created by this logical id (its state was lost): ours. During a replacement
              // only the replacement's own generation counts — never an older leftover one.
              const mine = yield* recovered(
                findOwned(
                  previous === undefined ? owner : generationOf(owner, instanceId),
                  previous !== undefined,
                  scope,
                  props as Record<string, unknown>,
                  previous,
                ),
              );
              if (mine !== undefined) return toAttrs(mine, props, scope);
            } else if (
              byName &&
              namePropOf !== undefined &&
              (props as Record<string, unknown>)[namePropOf] === undefined
            ) {
              // A generated name: the object this instance created (an interrupted create
              // being recovered or deleted) carries exactly this name.
              const name = yield* generateName(id, instanceId);
              const mine = yield* recovered(
                findByName(name, scope, props as Record<string, unknown>, previous),
              );
              if (mine !== undefined) return toAttrs(mine, props, scope);
            }
            if (spec.adoptBy === undefined) return undefined;
            const key = spec.adoptBy.key?.(props);
            const match = spec.adoptBy.match?.(props);
            let existing: Res | undefined;
            if (key !== undefined) existing = yield* observe(key as Attrs, scope);
            else if (match !== undefined && ops.list) {
              // Under the props' parent (a child's `sourceId`), nothing else as a filter.
              existing = yield* findUnique(
                { ...scope, ...pick(props as Record<string, unknown>, keyMembers) },
                match,
                props as Record<string, unknown>,
              );
            }
            if (existing === undefined) return undefined;
            const attrs = toAttrs(existing, props, scope);
            // During a replacement, finding the generation being replaced means the
            // replacement does not exist yet (a delete-first replace frees it).
            if (isPrevious(attrs)) return undefined;
            return Unowned(attrs);
          }
          const found = yield* observe(output, scope);
          return found === undefined ? undefined : toAttrs(found, olds as Props, scope);
        }),

        reconcile: Effect.fn(function* ({ id, fqn, instanceId, news, olds, output }) {
          const props = { ...(news as Record<string, unknown>) };
          const scope = yield* resolveScope(cloud, type, props, output);
          // This generation's marker: a replacement (a new instance id) never finds the
          // generation it replaces.
          const owner =
            metadataProp === undefined ? undefined : generationOf(yield* ownerOf(fqn), instanceId);
          if (owner !== undefined && metadataProp !== undefined) {
            // The marker goes with the user's metadata on every write (an update replaces
            // all of it); `toAttrs` removes it again.
            props[metadataProp] = withOwner(props[metadataProp], owner);
          }
          const generatedName =
            spec.physicalName !== undefined && props[spec.physicalName.prop] === undefined;
          if (spec.physicalName && props[spec.physicalName.prop] === undefined) {
            // Keep the recorded name unless it was the config's own (an explicit name the
            // config no longer gives): then the generated one, as documented.
            // (Only for a name the update can change: a create-only one stays.)
            const renamable =
              updateMembers.has(spec.physicalName.prop) && !replaceKeys.has(spec.physicalName.prop);
            const explicitBefore = renamable
              ? (olds as Record<string, unknown> | undefined)?.[spec.physicalName.prop]
              : undefined;
            const current =
              explicitBefore === undefined
                ? (output as Record<string, unknown> | undefined)?.[spec.physicalName.prop]
                : undefined;
            props[spec.physicalName.prop] = current ?? (yield* generateName(id, instanceId));
          }

          // Observe — `output` is a cache of the identity, never proof it exists. Without
          // one (a first create, or a create whose state was never saved), the object this
          // logical id may already have created is found by its marker or generated name.
          const unfinishedKey = `${type}|${fqn}|${instanceId}`;
          const unfinished = unfinishedCreates.get(unfinishedKey);
          const fromUnfinished =
            output === undefined && unfinished !== undefined
              ? yield* observe(unfinished as Attrs, scope)
              : undefined;
          let observed: Res | undefined =
            output !== undefined
              ? yield* observe(output, scope)
              : fromUnfinished !== undefined
                ? fromUnfinished
                : spec.takeOver
                  ? yield* observe(spec.takeOver(props as Props) as Attrs, scope)
                  : owner !== undefined
                    ? yield* findOwned(owner, true, scope, props)
                    : byName && generatedName && namePropOf !== undefined
                      ? yield* findByName(props[namePropOf] as string, scope, props)
                      : undefined;

          // Ensure — create when missing (greenfield, or deleted out of band).
          if (observed === undefined) {
            if (!ops.create) {
              const key = output !== undefined ? spec.key(output) : spec.takeOver?.(props as Props);
              return yield* new TakeOverTargetNotFound({
                message: `${type}: the object to take over (${JSON.stringify(key)}) does not exist; it is created outside the stack (e.g. connected in the Better Stack app)`,
                type,
                key: key ?? {},
              });
            }
            const body = {
              ...pick(scope as Record<string, unknown>, createMembers),
              ...pick(
                omit(
                  props,
                  inPlaceKeys.filter((key) => !inPlace[key]!.onCreate),
                ),
                createMembers,
              ),
            };
            const created = yield* create(
              body,
              news as Props,
              owner !== undefined
                ? findOwned(owner, true, scope, props)
                : byName && generatedName && namePropOf !== undefined
                  ? findByName(props[namePropOf] as string, scope, props)
                  : undefined,
            );
            let attrs = toAttrs(created, props as Props, scope);
            unfinishedCreates.set(unfinishedKey, spec.key(attrs));
            const postCreate = pick(props, updateOnly);
            if (ops.update && Object.keys(postCreate).length > 0) {
              yield* ops.update({ ...address(ops.update, attrs, scope), ...postCreate });
            }
            yield* syncInPlace(attrs, props, undefined, scope, true);
            // A create that ends in a failed state is deleted again (it is unusable, and the
            // next deploy would otherwise find it by its marker); a timeout leaves it to
            // the next deploy, which finds and converges it.
            const waited = yield* waitOn("create", attrs, scope, spec.wait?.create).pipe(
              Effect.tapError((error) =>
                error._tag === "WaitFailed" && ops.delete
                  ? Effect.ignore(ops.delete(address(ops.delete, attrs, scope)))
                  : Effect.void,
              ),
            );
            if (waited !== undefined || Object.keys(postCreate).length > 0) {
              const fresh = waited ?? (yield* observe(attrs, scope));
              if (fresh !== undefined) attrs = toAttrs(fresh, props as Props, scope);
            }
            unfinishedCreates.delete(unfinishedKey);
            return attrs;
          }

          // Still provisioning (a create that timed out last time, recovered by its marker or
          // name, or whose state was saved while it was pending): wait for it as a create would.
          // An object in a failed state is left to the update below.
          const createWait = spec.wait?.create;
          if (
            createWait !== undefined &&
            spec.takeOver === undefined &&
            !createWait.until(observed) &&
            !(createWait.failWhen?.(observed) ?? false)
          ) {
            observed =
              (yield* waitOn(
                "create",
                toAttrs(observed, props as Props, scope),
                scope,
                createWait,
              )) ?? observed;
          }

          if (
            owner !== undefined &&
            metadataProp !== undefined &&
            news[metadataProp] === undefined
          ) {
            // No metadata in the config keeps what the object has: only the marker is ensured.
            props[metadataProp] = withOwner(
              (observed as Record<string, unknown>)[metadataProp],
              owner,
            );
          }

          // Sync — send only what differs from the observed object. A member the
          // response omits (write-only) is compared against the previous props.
          let attrs = toAttrs(observed, props as Props, scope);
          const previous = olds as Record<string, unknown> | undefined;
          let wrote = false;
          if (ops.update) {
            const live = observed as Record<string, unknown>;
            const delta: Record<string, unknown> = {};
            for (const key of updateMembers) {
              if (replaceKeys.has(key) || inPlaceKeys.includes(key) || key in spec.key(attrs))
                continue;
              if ((SCOPE_MEMBERS as ReadonlyArray<string>).includes(key)) continue;
              const want = props[key];
              if (want === undefined) {
                if (
                  spec.nullOnRemove?.includes(key as never) &&
                  previous?.[key] !== undefined &&
                  previous[key] !== null
                ) {
                  delta[key] = null;
                }
                continue;
              }
              const have =
                live[key] !== undefined
                  ? live[key]
                  : previous === undefined
                    ? undefined
                    : previous[key];
              if (spec.compare?.[key as keyof Props & string] === "subset") {
                if (!subsetMatches(want, live[key], previous?.[key])) delta[key] = want;
              } else if (previous === undefined && live[key] === undefined) delta[key] = want;
              else if (!same(want, have)) delta[key] = want;
            }
            for (const [key, other] of Object.entries(spec.sentWith ?? {})) {
              if (key in delta && props[other as string] !== undefined) {
                delta[other as string] ??= props[other as string];
              }
            }
            if (Object.keys(delta).length > 0) {
              yield* ops.update({ ...address(ops.update, attrs, scope), ...delta });
              wrote = true;
            }
          }
          yield* syncInPlace(
            attrs,
            props,
            previous,
            scope,
            false,
            observed as Record<string, unknown>,
          );
          if (wrote || inPlaceKeys.length > 0) {
            const waited = yield* waitOn("update", attrs, scope, spec.wait?.update);
            observed = waited ?? (wrote ? yield* observe(attrs, scope) : observed);
            if (observed !== undefined) attrs = toAttrs(observed, props as Props, scope);
          }
          unfinishedCreates.delete(unfinishedKey);
          return attrs;
        }),

        delete: Effect.fn(function* ({ olds, output }) {
          if (!ops.delete) return;
          const scope = yield* resolveScope(cloud, type, olds as Record<string, unknown>, output);
          // Already gone (deleted, or still answering `destroyed`): nothing to delete, and the
          // API would refuse the delete of a destroyed object.
          if ((ops.read || spec.readViaList) && (yield* observe(output, scope)) === undefined) {
            return;
          }
          if (spec.beforeDelete) yield* spec.beforeDelete(output);
          const call = Effect.asVoid(
            Effect.catchIf(
              ops.delete(address(ops.delete, output, scope)),
              isGone,
              () => Effect.void,
            ),
          );
          if (spec.retryDelete === undefined) {
            yield* call;
          } else {
            const retry = budgeted("retryDelete", {
              timeout: "2 minutes",
              interval: "5 seconds",
              ...spec.retryDelete,
            });
            const interval = Duration.fromInputUnsafe(retry.interval);
            yield* Effect.retry(call, {
              while: retry.while,
              schedule: Schedule.spaced(interval),
              times: Math.ceil(
                Duration.toMillis(Duration.fromInputUnsafe(retry.timeout)) /
                  Math.max(1, Duration.toMillis(interval)),
              ),
            });
          }
          if (spec.wait?.delete) {
            yield* waitFor(
              observe(output, scope),
              budgeted("delete", {
                until: (state: Res | undefined) => state === undefined,
                ...spec.wait.delete,
              }),
              { resourceType: type, phase: "delete" },
            );
          }
        }),

        list: () =>
          Effect.gen(function* () {
            if (spec.list === false || !ops.list) return [];
            const scope = yield* resolveScope(cloud, type, undefined, undefined);
            const list = ops.list;
            const base = { ...scope, ...spec.list?.input };
            const inputs = spec.list?.parents
              ? (yield* spec.list.parents).map((parent) => ({ ...base, ...parent }))
              : [base];
            const items: Array<Attrs> = [];
            for (const input of inputs) {
              const page = yield* Stream.runCollect(list.items(pick(input, membersOf(list))));
              for (const item of page) {
                // With a marker, only what some Alchemy stack created (this backs nuke).
                if (
                  metadataProp !== undefined &&
                  !isAlchemyOwned((item as Record<string, unknown>)[metadataProp])
                ) {
                  continue;
                }
                items.push(toAttrs(item, undefined, scope));
              }
            }
            return items;
          }),

        lookup: Effect.fn(function* (lookup: R["Lookup"]) {
          const given = lookup as Record<string, unknown>;
          const scope = yield* resolveScope(cloud, type, given, undefined);
          // The key, when the lookup carries every key member (`{ id }`, `{ sourceId, id }`).
          const key = spec.lookup?.key ? spec.lookup.key(lookup) : pick(given, keyMembers);
          const keyed = keyMembers.every(
            (member) => key[member] !== undefined && key[member] !== "",
          );
          const match = spec.lookup?.match;
          if (!keyed && match !== undefined) {
            // A natural key: list (under the lookup's parent, with the lookup's own members as
            // filters where the list takes them) and require exactly one match.
            const found = yield* findUnique(
              { ...scope, ...given },
              (item) => match(lookup, item),
              given,
            );
            return found === undefined ? undefined : toAttrs(found, undefined, scope);
          }
          const found = yield* observe(key as Attrs, scope);
          return found === undefined ? undefined : toAttrs(found, undefined, scope);
        }),
      };
    }) as any,
    // Casts: the provider object is assembled from the generic spec (Props/Attrs/Res as type
    // parameters); TypeScript cannot relate it to `Provider.effect`'s resource-specific
    // signature without spelling out every member's variance.
  ) as any;
};
