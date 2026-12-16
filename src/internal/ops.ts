/**
 * Adapters over generated SDK operations that keep their input schema, so a
 * wrapped operation can still be handed to `crud` (which reads an
 * operation's members from that schema):
 *
 * - `keepInput` / `wrapOp` — any hand-written call, carrying an operation's input schema.
 * - `withInput` — send extra members on every call (`force: true` on a delete).
 * - `mapOutput` / `mapItems` — reshape a response, or every item of a list
 *   (a member typed as a string that the response answers as a number).
 * - `withParent` / `listWithParent` — child resources whose responses omit the
 *   parent's id (a dashboard chart has no `dashboard_id`, a status page
 *   section no `status_page_id`): stamp the request's parent members, as
 *   strings, onto every response, so the attributes, `list` and `lookup`
 *   always carry the full key.
 * - `withoutNulls` — an object without its `null` members.
 */
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { BetterStackOpContext } from "../sdk/protocol.ts";
import type { Call, ListCall, Tagged } from "./crud.ts";
import type { HasInputSchema } from "./fields.ts";

type Op<I, O, E> = ((input: I) => Effect.Effect<O, E, BetterStackOpContext>) & HasInputSchema;
type ListOp<I, O, E> = HasInputSchema & {
  readonly items: (input: I) => Stream.Stream<O, E, BetterStackOpContext>;
};

/** `target` carrying `source`'s input schema (a hand-written call standing in for an SDK operation). */
export const keepInput = <F extends object>(
  target: F,
  source: HasInputSchema,
): F & HasInputSchema =>
  Object.defineProperty(target, "input", {
    get: () => source.input,
    enumerable: true,
  }) as F & HasInputSchema;

/** `call` in place of `op`, with `op`'s input schema (so `crud` derives the same members). */
export const wrapOp = <O, E extends Tagged>(
  op: HasInputSchema,
  call: (input: any) => Effect.Effect<O, E, BetterStackOpContext>,
): Call<O, E> => keepInput((input: any) => call(input), op);

/** `op` with `extra` merged into every input (after the caller's members). */
export const withInput = <I, O, E>(op: Op<I, O, E>, extra: Partial<I>): Op<I, O, E> =>
  keepInput((input: I) => op({ ...input, ...extra }), op);

/** `op` with its response passed through `f`. */
export const mapOutput = <I, O, B, E>(op: Op<I, O, E>, f: (output: O) => B): Op<I, B, E> =>
  keepInput((input: I) => Effect.map(op(input), f), op);

/** A paginated `op` with every item passed through `f`. */
export const mapItems = <I, O, B, E>(op: ListOp<I, O, E>, f: (item: O) => B): ListOp<I, B, E> =>
  keepInput({ items: (input: I) => Stream.map(op.items(input), f) }, op);

/** The parent members `keys` of a request, as strings (absent ones left out). */
const parentOf = <K extends string>(input: unknown, keys: ReadonlyArray<K>) =>
  Object.fromEntries(
    keys.flatMap((key) => {
      const value = (input as Record<string, unknown> | undefined)?.[key];
      return value === undefined || value === null ? [] : [[key, String(value)]];
    }),
  ) as { [P in K]: string };

/** `op`, with the request's parent members (`dashboardId`, `sourceId`, …) added to its response. */
export const withParent = <O extends object, E extends Tagged, K extends string>(
  op: Call<O, E>,
  keys: ReadonlyArray<K>,
): Call<O & { [P in K]: string }, E> =>
  wrapOp(op, (input) =>
    Effect.map(op(input), (response) => ({ ...response, ...parentOf(input, keys) })),
  );

/** `list`, with the request's parent members added to every item. */
export const listWithParent = <O extends object, E extends Tagged, K extends string>(
  list: ListCall<O, E>,
  keys: ReadonlyArray<K>,
): ListCall<O & { [P in K]: string }, E> => ({
  input: list.input,
  items: (input: unknown) =>
    Stream.map(list.items(input), (item) => ({ ...item, ...parentOf(input, keys) })),
});

/**
 * The parent's id for `toAttributes`: what `withParent` / `listWithParent` stamped on the
 * response (reads and lists), else the props (create and update answer the bare child).
 */
export const parentIdOf = <K extends string>(
  key: K,
  response: object,
  props: { readonly [P in K]?: string } | undefined,
): string | undefined => {
  const stamped = (response as Partial<Record<K, unknown>>)[key];
  return stamped === undefined || stamped === null ? props?.[key] : String(stamped);
};

/** `item` without its `null` members (a reference's `name: null` on a plain `String` value). */
export const withoutNulls = <T extends object>(item: T): T =>
  Object.fromEntries(Object.entries(item).filter(([, value]) => value !== null)) as T;
