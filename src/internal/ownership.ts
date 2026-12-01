/**
 * Ownership markers for Better Stack Cloud objects, the way Alchemy's Hetzner
 * provider uses labels: every object a stack creates carries, in its
 * `metadata` string map, one entry
 *
 *     "alchemy": "<stack>/<stage>/<fqn>#<instance id>"
 *
 * (the stack name, the stage, the resource's fully-qualified logical id, and
 * the instance id of the generation that created it — a replacement is a new
 * generation of the same logical id, with its own marker).
 * With it:
 *
 * - a create whose state was never saved (it failed or timed out after the
 *   API accepted it) is found by the next deploy's create of the same
 *   generation (same instance id), which converges it instead of creating a
 *   duplicate or colliding with its generated name;
 * - a deploy with no state at all for a resource (a lost state store) finds
 *   an object any generation of this logical id created and adopts it;
 * - an object that matches the props but carries another owner's marker (or
 *   none) is reported `Unowned`: it is only taken over with `--adopt`;
 * - `list` (which backs `alchemy nuke`) returns only objects some Alchemy
 *   stack created.
 *
 * The marker is merged into the user's `metadata` on every write and removed
 * from the attributes, so it never shows up in a diff and the user's own keys
 * are untouched. It takes one of the API's 10 metadata slots.
 *
 * Cloud objects without `metadata` (networks, firewalls and their rules,
 * webhooks, children of a database or cluster) fall back to their name: an
 * object whose generated name is the one this logical id generates (names
 * end in the resource instance's random suffix) is this stack's. That covers
 * a create interrupted before its state was saved; it cannot recognise an
 * object whose name was set explicitly, nor one created under another
 * instance (a lost state store).
 */
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";

/** The `metadata` key of the marker. */
export const OWNER_KEY = "alchemy";

/** The marker of the logical resource `fqn` of the current stack and stage (any generation). */
export const ownerOf = (fqn: string): Effect.Effect<string, never, Stack | Stage> =>
  Effect.gen(function* () {
    const stack = yield* Stack;
    const stage = yield* Stage;
    return `${stack.name}/${stage}/${fqn}`;
  });

/** The marker of one generation (`instanceId`) of `owner` (from {@link ownerOf}). */
export const generationOf = (owner: string, instanceId: string): string => `${owner}#${instanceId}`;

/** Whether `marker` names `owner` (from {@link ownerOf}), in any generation. */
export const belongsTo = (marker: string | undefined, owner: string): boolean =>
  marker !== undefined && (marker === owner || marker.startsWith(`${owner}#`));

const asRecord = (metadata: unknown): Record<string, unknown> | undefined =>
  metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)
    : undefined;

/** The marker an object carries, `undefined` when it has none. */
export const markerOf = (metadata: unknown): string | undefined => {
  const value = asRecord(metadata)?.[OWNER_KEY];
  return typeof value === "string" ? value : undefined;
};

/** Whether some Alchemy stack created the object. */
export const isAlchemyOwned = (metadata: unknown): boolean => markerOf(metadata) !== undefined;

/** The user's metadata with the marker added (what is sent on create and update). */
export const withOwner = (metadata: unknown, owner: string): Record<string, unknown> => ({
  ...asRecord(metadata),
  [OWNER_KEY]: owner,
});

/** The metadata without the marker (what the attributes show). */
export const withoutOwner = <M>(metadata: M): M => {
  const record = asRecord(metadata);
  if (record === undefined || !(OWNER_KEY in record)) return metadata;
  const { [OWNER_KEY]: _, ...rest } = record;
  return rest as M;
};
