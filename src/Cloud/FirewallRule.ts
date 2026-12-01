import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { crud } from "../internal/crud.ts";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link FirewallRule}. Every prop replaces the rule when it changes. */
export interface FirewallRuleProps
  extends Omit<Cloud.CreateFirewallRuleRequest, "availabilityZone">, ZoneProp {}

/** Attributes of {@link FirewallRule}. */
export interface FirewallRuleAttributes
  extends Omit<Cloud.FirewallRule, "id" | "firewallId">, ZoneAttribute {
  /** The rule's ID, a UUID. */
  id: string;
  /**
   * The firewall the rule belongs to. Always set on a rule this stack
   * manages; a rule found by `list` carries it only when the API returns it.
   */
  firewallId: string;
}

/** Props for {@link FirewallRule.lookup}: a rule is addressed through its firewall. */
export interface FirewallRuleLookup {
  /** The firewall's ID. */
  firewallId: string;
  /** The rule's ID. */
  id: string;
  /** Zone the firewall lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type FirewallRule = Resource<
  "BetterStack.Cloud.FirewallRule",
  FirewallRuleProps,
  FirewallRuleAttributes,
  never,
  Providers,
  FirewallRuleLookup
>;

/**
 * One rule of a Better Stack Cloud {@link Firewall}: a direction, a
 * protocol, the addresses it applies to (CIDR) and a port range. Rules only
 * allow traffic. The change reaches every server using the firewall within
 * seconds.
 *
 * Better Stack can't update a rule: changing any prop (including
 * `firewallId`) creates the new rule first, then deletes the old one, so
 * the allowed traffic never has a gap. The API has no endpoint for one
 * rule, so the rule is read by listing its firewall's rules. A rule whose
 * firewall was deleted is gone with it.
 *
 * Use this resource to add rules one at a time (to a firewall whose other
 * rules are managed elsewhere, or alongside the default allow-all outbound
 * rule), or the firewall's inline `rules` to manage the whole set; not both
 * on one firewall. The rule must live in its firewall's availability zone:
 * pass `availabilityZone: firewall.availabilityZone` when the firewall is
 * not in the credentials' zone.
 *
 * There is nothing to adopt a rule by (rules have no name), so `--adopt`
 * never takes one over; a redeploy after a rule was deleted out of band
 * creates it again.
 *
 * **Zone.** A child doesn't take its zone from its parent: it uses its own
 * `availabilityZone`, else the credentials' zone. When the parent lives in
 * another zone, pass the parent's along (`availabilityZone:
 * parent.availabilityZone`), or every call for it answers `NotFound`.
 *
 * @see https://betterstack.com/docs/cloud/networks/firewalls/
 * **Ownership.** The API keeps no `metadata` for it and it has no generated name,
 * so nothing marks it as this stack's: `list` enumerates it under every parent, and a
 * create interrupted before its state was saved is not recognised by the next deploy
 * (which creates it again, or gets the API's conflict when its identity is unique).
 *
 * @see https://betterstack.com/docs/cloud/api/firewall-rules/create-firewall-rule/
 *
 * ### Opening ports
 * **Example:** SSH from anywhere
 * ```typescript
 * const firewall = yield* BetterStack.Cloud.Firewall("web", { name: "web-public" });
 * yield* BetterStack.Cloud.FirewallRule("ssh", {
 *   firewallId: firewall.id,
 *   direction: "inbound",
 *   protocol: "tcp",
 *   portFrom: 22,
 *   ipAddresses: ["0.0.0.0/0", "::/0"],
 * });
 * ```
 *
 * **Example:** A port range from a private range
 * ```typescript
 * yield* BetterStack.Cloud.FirewallRule("app-ports", {
 *   firewallId: firewall.id,
 *   direction: "inbound",
 *   protocol: "tcp",
 *   portFrom: 8000,
 *   portTo: 8099,
 *   ipAddresses: ["10.0.0.0/8"],
 * });
 * ```
 *
 * **Example:** Allow ping (a protocol without ports ignores `portFrom`)
 * ```typescript
 * yield* BetterStack.Cloud.FirewallRule("icmp", {
 *   firewallId: firewall.id,
 *   direction: "inbound",
 *   protocol: "icmp",
 *   portFrom: 0,
 *   ipAddresses: ["0.0.0.0/0"],
 * });
 * ```
 *
 * ### Looking up an existing rule
 * **Example:** Reference a rule by firewall and id
 * ```typescript
 * const existing = BetterStack.Cloud.FirewallRule.lookup({
 *   firewallId: "6f1c0a52-5d4e-4bb1-9b8e-0c1a2b3c4d5e",
 *   id: "0d9f6c1e-2a3b-4c5d-8e9f-a0b1c2d3e4f5",
 * });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const FirewallRule = Resource<FirewallRule>("BetterStack.Cloud.FirewallRule");

/**
 * `listFirewallRule`, with each rule carrying the firewall it was listed
 * under, so `list` (nuke), `lookup` and reads always know the rule's parent.
 */
// FIXME(spec): the cloud spec's FirewallRule response declares `firewall_id`,
// but the live API never returns it (create and list answer only `id`,
// `direction`, `protocol`, `ip_addresses`, `port_from`, `port_to`). Remove
// this wrapper once the response schema drops it or the API sends it.
const listRules = {
  input: Cloud.listFirewallRule.input,
  items: (input: Cloud.ListFirewallRuleRequest) =>
    Cloud.listFirewallRule
      .items(input)
      .pipe(Stream.map((rule) => ({ ...rule, firewallId: rule.firewallId ?? input.firewallId }))),
};

export const FirewallRuleProvider = () =>
  crud(FirewallRule, {
    // No get and no update (catalog `readViaList`, `noUpdate`): every create member replaces.
    ops: {
      create: Cloud.createFirewallRule,
      delete: Cloud.deleteFirewallRule,
      list: listRules,
    },
    key: (rule) => ({ firewallId: rule.firewallId, id: rule.id }),
    toAttributes: (rule, props) => ({
      ...rule,
      // The spec leaves the wire type of `id` open (`unknown`); attributes carry it as a string.
      id: String(rule.id),
      firewallId: rule.firewallId ?? props?.firewallId,
    }),
    readViaList: {
      input: (rule) => ({ firewallId: rule.firewallId }),
      match: (item, rule) => String(item.id) === rule.id,
    },
    // Enumerate every firewall's rules.
    list: {
      parents: Stream.runCollect(Cloud.listFirewall.items({})).pipe(
        Effect.map((firewalls) =>
          firewalls.map((firewall) => ({ firewallId: String(firewall.id) })),
        ),
      ),
    },
    lookup: { key: ({ firewallId, id }) => ({ firewallId, id }) },
    stables: ["id", "firewallId", "availabilityZone"],
  });
