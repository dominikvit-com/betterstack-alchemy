import { Resource } from "alchemy/Resource";
import * as Redacted from "effect/Redacted";
import { crud } from "../internal/crud.ts";
import type { TeamProp, ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link Webhook}. */
export interface WebhookProps
  extends
    Omit<Cloud.CreateWebhookRequest, "teamId" | "availabilityZone" | "name">,
    TeamProp,
    ZoneProp {
  /** The webhook's name. Defaults to a unique name generated from the stack, stage and logical id. Changes in place. */
  name?: string;
}

/** Attributes of {@link Webhook}. */
export interface WebhookAttributes extends Omit<Cloud.Webhook, "id" | "secret">, ZoneAttribute {
  /** The webhook's ID, a UUID. */
  id: string;
  /**
   * The secret deliveries are signed with: each one has an `X-Signature`
   * header of `sha256=` followed by the hex HMAC-SHA256 of the raw body,
   * keyed with this secret. Set when the webhook is created; to rotate it,
   * replace the webhook.
   */
  secret?: Redacted.Redacted<string> | undefined;
}

/** Props for {@link Webhook.lookup}: find a webhook this stack doesn't manage, by id or by name. */
export type WebhookLookup = (
  | {
      /** The webhook's ID. */
      id: string;
    }
  | {
      /** The webhook's name (the first webhook with it). */
      name: string;
    }
) & {
  /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
  availabilityZone?: string;
};

export type Webhook = Resource<
  "BetterStack.Cloud.Webhook",
  WebhookProps,
  WebhookAttributes,
  never,
  Providers,
  WebhookLookup
>;

/**
 * A Better Stack Cloud webhook: an HTTPS endpoint that receives a signed
 * JSON event (`object`, `event`, `occurred_at`, `data`) whenever a resource
 * of the listed `webhookTypes` is created, updated or destroyed in this
 * availability zone. Webhooks are free.
 *
 * Every prop but `teamId` and `availabilityZone` changes in place. Verify
 * deliveries with the `secret` attribute (`Redacted`); the API has no way
 * to rotate it, so replace the webhook to get a new one. Respond with a 2xx
 * within 10 seconds; after a delivery fails 10 attempts (about a day) the
 * API pauses the webhook by itself (`status: "paused"`); with `status:
 * "active"` in the config, the next deploy that changes the webhook resumes
 * it.
 *
 * **Ownership.** The API keeps no `metadata` for it, so the generated `name` (it ends
 * in the resource instance's random suffix) is what identifies an object this stack
 * created: a create interrupted before its state was saved is found by that name on
 * the next deploy. An explicitly named object can't be told apart from someone
 * else's (it is taken over only with `--adopt`), and `list` returns every object.
 *
 * @see https://betterstack.com/docs/cloud/integrations/webhooks/
 *
 * ### Creating a webhook
 * **Example:** Notify about servers and volumes
 * ```typescript
 * const hook = yield* BetterStack.Cloud.Webhook("events", {
 *   url: "https://example.com/hooks/betterstack",
 *   webhookTypes: ["server", "volume"],
 * });
 * ```
 *
 * **Example:** Created paused, enabled later
 * ```typescript
 * yield* BetterStack.Cloud.Webhook("audit", {
 *   name: "audit",
 *   url: "https://example.com/hooks/audit",
 *   webhookTypes: ["firewall", "ssh_key", "reserved_ip"],
 *   status: "paused",
 * });
 * ```
 *
 * ### Verifying deliveries
 * **Example:** Pass the signing secret to the receiver
 * ```typescript
 * const signingSecret = hook.secret; // Redacted<string>
 * ```
 *
 * ### Looking up an existing webhook
 * **Example:** Reference a webhook by name
 * ```typescript
 * const existing = BetterStack.Cloud.Webhook.lookup({ name: "audit" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const Webhook = Resource<Webhook>("BetterStack.Cloud.Webhook");

export const WebhookProvider = () =>
  crud(Webhook, {
    ops: {
      create: Cloud.createWebhook,
      read: Cloud.getWebhook,
      update: Cloud.updateWebhook,
      delete: Cloud.deleteWebhook,
      list: Cloud.listWebhook,
    },
    key: (webhook) => ({ id: webhook.id }),
    // Ownership: no `metadata`; the generated name identifies it (see the Ownership note in the JSDoc).
    owner: "name",
    toAttributes: ({ secret, ...webhook }) => ({
      ...webhook,
      // The spec leaves the wire type of `id` open (`unknown`); attributes carry it as a string.
      id: String(webhook.id),
      // The SDK decodes the sensitive `secret` as `Redacted`; never let a plain string through.
      secret: secret === undefined || Redacted.isRedacted(secret) ? secret : Redacted.make(secret),
    }),
    physicalName: { prop: "name" },
    // Names aren't unique: adopt only a webhook with the same explicit name and URL.
    adoptBy: {
      match: (props) =>
        props.name === undefined
          ? undefined
          : (webhook) => webhook.name === props.name && webhook.url === props.url,
    },
    lookup: {
      match: (lookup, webhook) =>
        "id" in lookup ? String(webhook.id) === lookup.id : webhook.name === lookup.name,
    },
    stables: ["id", "teamId", "availabilityZone", "secret", "createdAt"],
  });
