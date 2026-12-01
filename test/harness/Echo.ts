/**
 * `BetterStackTest.Echo` — an in-memory resource that exercises the exact
 * published Alchemy (`alchemy@2.0.0-beta.87`) resource + provider API the
 * Better Stack resources are written against: a `Resource<…>` contract, a
 * `Provider.effect` provider with `diff` / `read` / `reconcile` / `delete` /
 * `list` / `lookup`, and a create-only prop that forces a replace.
 *
 * The "cloud" is a module-level Map, so the harness runs offline with no
 * credentials. It is test-only and never published.
 */
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

export interface EchoProps {
  /** Display name; updatable in place. */
  name: string;
  /** Free-form value; updatable in place. */
  value?: string;
  /** Create-only: changing it replaces the resource (a new `id`). */
  region?: string;
}

export interface EchoAttributes {
  /** Server-assigned id, stable across updates, new on replace. */
  id: string;
  name: string;
  value: string | undefined;
  region: string;
  /** Incremented by every write to the same id. */
  generation: number;
}

/** Find an unmanaged Echo by id. */
export interface EchoLookup {
  id: string;
}

export type Echo = Resource<
  "BetterStackTest.Echo",
  EchoProps,
  EchoAttributes,
  never,
  undefined,
  EchoLookup
>;

export const Echo = Resource<Echo>("BetterStackTest.Echo");

/** The in-memory "cloud", keyed by id. Exposed for out-of-band verification. */
export const cloud = new Map<string, EchoAttributes>();

let nextId = 0;

/** A typed "not found", the way an SDK operation reports a missing object. */
export class EchoNotFound extends Data.TaggedError("EchoNotFound")<{ readonly id: string }> {}

const get = (id: string) =>
  Effect.suspend(() => {
    const found = cloud.get(id);
    return found ? Effect.succeed({ ...found }) : Effect.fail(new EchoNotFound({ id }));
  });

const DEFAULT_REGION = "eu";

export const EchoProvider = () =>
  Provider.effect(
    Echo,
    Effect.gen(function* () {
      return {
        stables: ["id", "region"],
        diff: Effect.fn(function* ({ news, olds }) {
          // `news` may still hold unresolved Outputs at plan time.
          if (!isResolved(news)) return undefined;
          if ((news.region ?? DEFAULT_REGION) !== (olds.region ?? DEFAULT_REGION)) {
            return { action: "replace" } as const;
          }
          if (news.name !== olds.name || news.value !== olds.value) {
            return { action: "update", stables: ["id", "region"] } as const;
          }
          return { action: "noop" } as const;
        }),
        read: Effect.fn(function* ({ output }) {
          if (!output?.id) return undefined;
          return yield* get(output.id).pipe(
            Effect.catchTag("EchoNotFound", () => Effect.undefined),
          );
        }),
        reconcile: Effect.fn(function* ({ news, output }) {
          // Observe
          const observed = output?.id
            ? yield* get(output.id).pipe(Effect.catchTag("EchoNotFound", () => Effect.undefined))
            : undefined;
          // Ensure
          const current: EchoAttributes = observed ?? {
            id: `echo-${++nextId}`,
            name: news.name,
            value: news.value,
            region: news.region ?? DEFAULT_REGION,
            generation: 0,
          };
          // Sync (skip the write on a no-op)
          if (observed && observed.name === news.name && observed.value === news.value) {
            return observed;
          }
          const next = {
            ...current,
            name: news.name,
            value: news.value,
            generation: current.generation + 1,
          };
          cloud.set(next.id, next);
          return { ...next };
        }),
        delete: Effect.fn(function* ({ output }) {
          cloud.delete(output.id);
        }),
        list: () => Effect.sync(() => [...cloud.values()].map((attrs) => ({ ...attrs }))),
        lookup: Effect.fn(function* ({ id }) {
          return yield* get(id).pipe(Effect.catchTag("EchoNotFound", () => Effect.undefined));
        }),
      };
    }),
  );
