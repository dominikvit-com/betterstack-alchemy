/**
 * `syncAttachments` — converge a list of attached ids (networks, firewalls)
 * through one attach and one detach action per id.
 *
 * Detaches run before attaches, so swapping the single allowed firewall of a
 * load balancer or object cache never holds two at once. A detach that
 * answers the typed `NotFound` (the network or firewall is already gone)
 * counts as done.
 */
import * as Effect from "effect/Effect";
import type { BetterStackOpContext } from "../sdk/protocol.ts";
import type { Tagged } from "./crud.ts";

export interface SyncAttachments<E extends Tagged> {
  /** What is attached now (observed, or the previous props when the API never returns it). */
  readonly current: ReadonlyArray<string> | undefined;
  /** What should be attached. */
  readonly desired: ReadonlyArray<string>;
  readonly attach: (id: string) => Effect.Effect<unknown, E, BetterStackOpContext>;
  readonly detach: (id: string) => Effect.Effect<unknown, E, BetterStackOpContext>;
}

/** Detach what is no longer desired, then attach what is missing. */
export const syncAttachments = <E extends Tagged>(
  spec: SyncAttachments<E>,
): Effect.Effect<void, E, BetterStackOpContext> =>
  Effect.gen(function* () {
    const current = (spec.current ?? []).map(String);
    const desired = spec.desired.map(String);
    for (const id of current.filter((id) => !desired.includes(id))) {
      yield* Effect.catchIf(
        spec.detach(id),
        (error) => error._tag === "NotFound",
        () => Effect.void,
      );
    }
    for (const id of desired.filter((id) => !current.includes(id))) {
      yield* spec.attach(id);
    }
  });
