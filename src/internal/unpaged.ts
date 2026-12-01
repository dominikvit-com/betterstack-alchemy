/**
 * `unpaged(op)` — a list operation that answers every item in one response
 * (`{ data: [...] }`, no `page`/`meta`), shaped like a paginated one so
 * `crud`'s `readViaList`, `list` and `lookup` can stream it.
 *
 * The Cloud API's child collections (a load balancer's services and targets,
 * an object cache's buckets, a firewall's rules) are listed this way: the
 * generated SDK types them as plain `OperationMethod`s without `.items`.
 */
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { BetterStackOpContext } from "../sdk/protocol.ts";
import type { ListCall, Tagged } from "./crud.ts";
import type { HasInputSchema } from "./fields.ts";

/** A non-paginated SDK list operation: one response, its items in `data`. */
export interface UnpagedList<I, Item, E extends Tagged> extends HasInputSchema {
  (
    input: I,
  ): Effect.Effect<{ readonly data?: ReadonlyArray<Item> | undefined }, E, BetterStackOpContext>;
}

/** Wrap a non-paginated list operation as a {@link ListCall} (`.items` streams `data`). */
export const unpaged = <I, Item, E extends Tagged>(
  op: UnpagedList<I, Item, E>,
): ListCall<Item, E> => ({
  input: op.input,
  items: (input: I) => Stream.fromIterableEffect(Effect.map(op(input), (page) => page.data ?? [])),
});
