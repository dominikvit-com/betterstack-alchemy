import * as Effect from "effect/Effect";

/**
 * Sync `connectedSourceIds` (a source's, a collector's) to `desired`. An
 * update only ever adds connections; `[]` is the one value that removes them
 * (documented on `connected_source_ids`). So when an id of the previous
 * deploy is gone from the list, disconnect everything first, then connect
 * what is listed.
 */
export const syncConnectedSources = <A, E, R>(
  desired: ReadonlyArray<string>,
  previous: ReadonlyArray<string> | null | undefined,
  send: (ids: ReadonlyArray<string>) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  const kept = new Set(desired.map(String));
  const dropped = (previous ?? []).some((id) => !kept.has(String(id)));
  return dropped && desired.length > 0 ? Effect.andThen(send([]), send(desired)) : send(desired);
};
