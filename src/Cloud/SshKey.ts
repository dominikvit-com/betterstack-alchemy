import { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { crud } from "../internal/crud.ts";
import { rejectedFields } from "../internal/fields.ts";
import { wrapOp } from "../internal/ops.ts";
import type { TeamProp, ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link SshKey}. */
export interface SshKeyProps
  extends
    Omit<Cloud.CreateSshKeyRequest, "teamId" | "availabilityZone" | "slug">,
    TeamProp,
    ZoneProp {
  /**
   * The key's name, unique in its team: up to 255 characters, starting and
   * ending with a letter or digit, with dots, hyphens and underscores in
   * between. Defaults to a unique name generated from the stack, stage and
   * logical id. Changing it replaces the key.
   */
  slug?: string;
}

/** Attributes of {@link SshKey}. */
export interface SshKeyAttributes extends Omit<Cloud.SshKey, "slug">, ZoneAttribute {
  /** The key's name, unique in its team. It identifies the key. */
  slug: string;
  /** The servers the key was attached to by this stack (the API never returns them). */
  serverIds?: ReadonlyArray<string> | undefined;
}

/** Props for {@link SshKey.lookup}: find a key this stack doesn't manage. */
export interface SshKeyLookup {
  /** The key's slug. */
  slug: string;
  /** Zone to look in, such as `us-west-2a`. Keys exist in every zone. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

/**
 * The key can't be deleted yet: a server still lists it, and detaching it
 * there isn't possible — typically a server destroyed OUTSIDE the stack
 * (console, API): its record keeps the key until Better Stack purges it, and
 * a detach of a destroyed server answers 404 (live, 2026-12-01). `holders`
 * names the servers that still list the key. The state row stays: run
 * `destroy` again later and it succeeds once the record is purged.
 */
export class SshKeyHeld extends Data.TaggedError("SshKeyHeld")<{
  readonly message: string;
  readonly slug: string;
  readonly holders: ReadonlyArray<{
    readonly id: string;
    readonly name?: string;
    readonly status?: string;
  }>;
}> {}

/** The servers (destroyed ones included, as the API lists them) that still list `slug`. */
const holdersOf = (slug: string, availabilityZone: string | undefined) =>
  Cloud.listServer.items({ availabilityZone }).pipe(
    Stream.filter((server) => (server.sshKeys ?? []).map(String).includes(slug)),
    Stream.map((server) => ({ id: String(server.id), name: server.name, status: server.status })),
    Stream.runCollect,
    Effect.map((items) => Array.from(items)),
    Effect.orElseSucceed(() => []),
  );

/**
 * `delete_ssh_key`, with a refusal because a server still holds the key
 * turned into the explanatory {@link SshKeyHeld} (retried within the delete
 * budget like the refusal itself).
 */
const deleteSshKey = wrapOp(Cloud.deleteSshKey, (input: Cloud.DeleteSshKeyRequest) =>
  Cloud.deleteSshKey(input).pipe(
    Effect.catchTag("SshKeyInUse", () =>
      Effect.flatMap(holdersOf(input.slug, input.availabilityZone), (holders) =>
        Effect.fail(
          new SshKeyHeld({
            slug: input.slug,
            holders,
            message: `SSH key '${input.slug}' is still held by ${
              holders.length > 0
                ? holders
                    .map(
                      (h) =>
                        `server ${h.id}${h.name ? ` (${h.name})` : ""}${h.status ? `, ${h.status}` : ""}`,
                    )
                    .join("; ")
                : "a server the API no longer lists"
            }. A destroyed server keeps its keys until Better Stack purges its record and can't be detached from; destroy will succeed once Better Stack purges that record, so run it again later.`,
          }),
        ),
      ),
    ),
  ),
);

export type SshKey = Resource<
  "BetterStack.Cloud.SshKey",
  SshKeyProps,
  SshKeyAttributes,
  never,
  Providers,
  SshKeyLookup
>;

/**
 * An SSH key for the root user of Better Stack Cloud servers. It is added to
 * a server when the server is created, or later through `serverIds` (attach
 * and detach run as their own API actions, in place).
 *
 * Keys are global to the team: a key created in one zone exists in every
 * zone. `publicKey`, `slug` and `teamId` can't change: changing one replaces
 * the key. A deleted key's slug stays taken until the delete finishes in
 * every zone, so replacing a key that keeps an explicit `slug` deletes the
 * old key first and retries the create (for up to 2 minutes) while the API
 * rejects that slug; leave `slug` out to get a fresh generated one instead.
 *
 * **Deleting.** The API refuses to delete a key any server still has, so
 * the delete first detaches it from every server (`detach` with `all:
 * true`), then deletes, retrying for up to 2 minutes. A server destroyed
 * outside the stack keeps listing its keys until Better Stack purges its
 * record and can't be detached from: then the delete fails with
 * {@link SshKeyHeld} naming that server, the state row stays, and a later
 * `destroy` succeeds once the record is gone (observed live, 2026-12-01).
 *
 * **Ownership.** Every object the stack creates carries an `alchemy` entry in its
 * `metadata` (`<stack>/<stage>/<resource id>#<instance>`), added on every write and left out of
 * the attributes and of diffs; your own keys are untouched (it takes one of the 10
 * slots). A deploy that lost track of an object it created (a create that failed or
 * was interrupted after the API accepted it) finds it by that marker and converges
 * it instead of creating another; `list` (and so `alchemy nuke`) returns only
 * Alchemy-created objects; an object that matches but carries no marker of this
 * resource is taken over only with `--adopt`.
 *
 * @see https://betterstack.com/docs/cloud/servers/
 *
 * ### Creating an SSH key
 * **Example:** Generated slug
 * ```typescript
 * const key = yield* BetterStack.Cloud.SshKey("deploy", {
 *   publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEF0uIiLF54lpavoiG7O95cChLJ80vbi0Nh08Kf3+G/a me@example.com",
 * });
 * ```
 *
 * **Example:** Explicit slug and tags
 * ```typescript
 * yield* BetterStack.Cloud.SshKey("laptop", {
 *   slug: "my-laptop",
 *   publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEF0uIiLF54lpavoiG7O95cChLJ80vbi0Nh08Kf3+G/a me@example.com",
 *   metadata: { owner: "platform" },
 * });
 * ```
 *
 * ### Attaching to servers
 * **Example:** Add the key to running servers
 * ```typescript
 * yield* BetterStack.Cloud.SshKey("ops", {
 *   publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEF0uIiLF54lpavoiG7O95cChLJ80vbi0Nh08Kf3+G/a me@example.com",
 *   serverIds: ["srv_123"],
 * });
 * ```
 *
 * ### Looking up an existing key
 * **Example:** Reference a key by slug
 * ```typescript
 * const existing = BetterStack.Cloud.SshKey.lookup({ slug: "my-laptop" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const SshKey = Resource<SshKey>("BetterStack.Cloud.SshKey");

export const SshKeyProvider = () =>
  crud(SshKey, {
    ops: {
      create: Cloud.createSshKey,
      read: Cloud.getSshKey,
      update: Cloud.updateSshKey,
      delete: deleteSshKey,
      list: Cloud.listSshKey,
    },
    key: (key) => ({ slug: key.slug }),
    // Ownership: an `alchemy` marker in `metadata` (see the Ownership note in the JSDoc).
    owner: { metadata: "metadata" },
    physicalName: { prop: "slug" },
    // An explicit slug must be freed before the replacement can take it.
    deleteFirst: (news, olds) => news.slug !== undefined && news.slug === olds.slug,
    retryCreate: {
      // Only a `ValidationFailed` (422 `validation_failed`) on `slug` itself, and only for a slug
      // the config pins: the docs give a taken slug no code of its own, so `details` names it.
      while: (error, props) =>
        error._tag === "ValidationFailed" &&
        props.slug !== undefined &&
        rejectedFields(error).includes("slug"),
      timeout: "2 minutes",
      interval: "5 seconds",
    },
    echo: ["serverIds"],
    inPlace: {
      serverIds: {
        items: true,
        onCreate: true,
        add: (key, serverIds) =>
          Cloud.attachSshKey({
            slug: key.slug,
            availabilityZone: key.availabilityZone,
            serverIds: [...serverIds],
          }),
        remove: (key, serverIds) =>
          Cloud.detachSshKey({
            slug: key.slug,
            availabilityZone: key.availabilityZone,
            serverIds: [...serverIds],
          }),
      },
    },
    // A slug is unique in its team: an explicit one names the key to adopt.
    adoptBy: { key: (props) => (props.slug === undefined ? undefined : { slug: props.slug }) },
    // The API refuses to delete a key ANY server still has — this stack's attachments, a server
    // created with the key in `sshKeys`, anyone's: detach it everywhere first (`all: true`, the
    // documented way; live 2026-12-01: 202 with `servers: { queued, skipped }`). A destroyed
    // server can't be detached from (it is skipped): the delete then retries, bounded.
    beforeDelete: (key) =>
      Cloud.detachSshKey({
        slug: key.slug,
        availabilityZone: key.availabilityZone,
        all: true,
      }).pipe(Effect.catchTag("NotFound", () => Effect.void)),
    retryDelete: {
      while: (error) => error._tag === "SshKeyHeld",
      timeout: "2 minutes",
      interval: "5 seconds",
    },
    lookup: { key: ({ slug }) => ({ slug }) },
    stables: ["slug", "teamId", "availabilityZone", "createdAt"],
  });
