/**
 * Saved state from a version that used another name for a prop or an attribute.
 *
 * The engine hands a provider the props and attributes an earlier version saved, as they were
 * saved. `withRenamed` gives the provider below it the current names, so an upgrade neither
 * replaces the object nor loses track of it, and plans one `update` that saves the new names.
 */
import * as Provider from "alchemy/Provider";
import type { ResourceClassLike, ResourceLike } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { CrudRequirements } from "./crud.ts";

/** `{ oldName: "newName" }`, for props and attributes alike. */
export type Renames = Readonly<Record<string, string>>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** `value` under the current names; a current name already there wins. */
export const renameMembers = <A>(value: A, renames: Renames): A => {
  if (!isRecord(value) || !Object.keys(renames).some((old) => old in value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(value)) {
    const name = renames[key] ?? key;
    if (name !== key && value[name] !== undefined) continue;
    out[name] = member;
  }
  return out as A;
};

/** The provider `layer`, reading state (and config) that still has the old names. */
export const withRenamed = <R extends ResourceLike>(
  resource: ResourceClassLike<R>,
  renames: Renames,
  layer: Layer.Layer<Provider.Provider<R>, never, CrudRequirements>,
): Layer.Layer<Provider.Provider<R>, never, CrudRequirements> => {
  const tag = Provider.Provider<R>(resource.Type);
  const current = (input: any) => ({
    ...input,
    ...Object.fromEntries(
      ["news", "olds", "output", "previous"]
        .filter((key) => input[key] !== undefined)
        .map((key) => [key, renameMembers(input[key], renames)]),
    ),
  });
  return Layer.effect(
    tag as any,
    Effect.map(tag, (service: any) => ({
      ...service,
      read: (input: any) => service.read(current(input)),
      reconcile: (input: any) => service.reconcile(current(input)),
      delete: (input: any) => service.delete(current(input)),
      diff: (input: any) =>
        Effect.map(service.diff(current(input)), (diff: any) => {
          const stale = Object.keys(renames).some((old) => old in (input.output ?? {}));
          if (!stale || (diff !== undefined && diff.action === "replace")) return diff;
          // The saved attributes have no value under the new name yet: resources that read it
          // wait for this update instead of planning with `undefined`.
          const stables = ((diff?.stables ?? service.stables ?? []) as string[]).filter(
            (key) => !Object.values(renames).includes(key),
          );
          return { action: "update", stables };
        }),
    })),
  ).pipe(Layer.provide(layer)) as any;
};
