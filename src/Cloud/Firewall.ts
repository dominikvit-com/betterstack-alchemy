import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { crud } from "../internal/crud.ts";
import type { TeamProp, ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/**
 * One rule of a firewall's inline {@link FirewallProps.rules}: the same
 * fields as a {@link FirewallRule} resource, without the firewall.
 */
export interface FirewallRuleSpec extends Omit<
  Cloud.CreateFirewallRuleRequest,
  "firewallId" | "availabilityZone"
> {}

/** Props of {@link Firewall}. */
export interface FirewallProps extends TeamProp, ZoneProp {
  /**
   * The firewall's name, unique in your organization. Defaults to a unique
   * name generated from the stack, stage and logical id. Changes in place.
   */
  name?: string;
  /**
   * The firewall's complete rule set, managed inline (like Hetzner's
   * `rules`). When set, the firewall's rules are converged to exactly this
   * list: missing rules are created, every other rule is deleted — including
   * the allow-all outbound rule the API adds to every new firewall, so list
   * an outbound rule if the servers must still connect out. An empty list
   * drops all traffic.
   *
   * Leave it out to leave the rules alone: the firewall keeps its default
   * outbound rule and you manage rules with {@link FirewallRule} resources.
   * Don't combine both on one firewall: the inline list deletes rules it
   * doesn't name.
   *
   * Better Stack can't change a rule in place, so a changed entry is a
   * delete plus a create of that one rule; unchanged rules are untouched.
   */
  rules?: ReadonlyArray<FirewallRuleSpec>;
  /**
   * Servers to attach the firewall to (like Hetzner's `applyTo`). Each
   * attach and detach is its own API action, run in place. A server carries
   * one firewall: attaching to a server that already has another one fails.
   * Attach either here or with the server's own `firewallIds`, not both.
   * The API doesn't list a firewall's servers, so only the servers named
   * here are tracked; they are detached before the firewall is deleted.
   */
  serverIds?: ReadonlyArray<string>;
}

/** Attributes of {@link Firewall}. */
export interface FirewallAttributes extends Omit<Cloud.Firewall, "id">, ZoneAttribute {
  /** The firewall's ID, a UUID. */
  id: string;
  /** The servers this stack attached the firewall to (the API never returns them). */
  serverIds?: ReadonlyArray<string> | undefined;
}

/** Props for {@link Firewall.lookup}: find a firewall this stack doesn't manage, by id or by name. */
export type FirewallLookup = (
  | {
      /** The firewall's ID. */
      id: string;
    }
  | {
      /** The firewall's name (unique in the organization). */
      name: string;
    }
) & {
  /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
  availabilityZone?: string;
};

export type Firewall = Resource<
  "BetterStack.Cloud.Firewall",
  FirewallProps,
  FirewallAttributes,
  never,
  Providers,
  FirewallLookup
>;

/**
 * A Better Stack Cloud firewall: a named set of inbound and outbound rules
 * that you attach to servers. Rules only allow traffic; whatever no rule
 * matches is dropped, in both directions. Firewalls are stateful (replies
 * to an allowed connection pass) and free.
 *
 * A firewall created through the API starts with one rule that allows all
 * outbound traffic and no inbound rule, so add at least an SSH rule before
 * attaching it to a server you need to reach. Rules are either listed
 * inline with `rules` (the whole set, converged on every change) or added
 * one by one as {@link FirewallRule} resources that take `firewall.id`.
 *
 * `name`, `rules` and `serverIds` change in place; `teamId` and
 * `availabilityZone` replace the firewall. A firewall is deleted after the
 * servers this stack attached it to are detached.
 *
 * **Ownership.** The API keeps no `metadata` for it, so the generated `name` (it ends
 * in the resource instance's random suffix) is what identifies an object this stack
 * created: a create interrupted before its state was saved is found by that name on
 * the next deploy. An explicitly named object can't be told apart from someone
 * else's (it is taken over only with `--adopt`), and `list` returns every object.
 *
 * @see https://betterstack.com/docs/cloud/networks/firewalls/
 *
 * ### Creating a firewall
 * **Example:** Inline rules (SSH and HTTPS in, everything out)
 * ```typescript
 * const web = yield* BetterStack.Cloud.Firewall("web", {
 *   rules: [
 *     { direction: "inbound", protocol: "tcp", portFrom: 22, ipAddresses: ["0.0.0.0/0", "::/0"] },
 *     { direction: "inbound", protocol: "tcp", portFrom: 443, ipAddresses: ["0.0.0.0/0", "::/0"] },
 *     { direction: "outbound", protocol: "any", portFrom: 0, ipAddresses: ["0.0.0.0/0", "::/0"] },
 *   ],
 * });
 * ```
 *
 * **Example:** Rules as separate resources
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
 * ### Attaching to servers
 * **Example:** Apply the firewall to a server
 * ```typescript
 * yield* BetterStack.Cloud.Firewall("app", {
 *   rules: [
 *     { direction: "inbound", protocol: "tcp", portFrom: 80, portTo: 443, ipAddresses: ["0.0.0.0/0"] },
 *   ],
 *   serverIds: [server.id],
 * });
 * ```
 *
 * ### Looking up an existing firewall
 * **Example:** Reference a firewall by name
 * ```typescript
 * const existing = BetterStack.Cloud.Firewall.lookup({ name: "web-public" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const Firewall = Resource<Firewall>("BetterStack.Cloud.Firewall");

type RuleFields = {
  readonly direction?: string | undefined;
  readonly protocol?: string | undefined;
  readonly ipAddresses?: ReadonlyArray<string> | undefined;
  readonly portFrom?: number | undefined;
  readonly portTo?: number | null | undefined;
};

/**
 * What makes two rules the same rule. Ports only count for protocols that
 * have them (`tcp`, `udp`), and a range of one port equals no `portTo`.
 */
const ruleIdentity = (rule: RuleFields): string => {
  const ported = rule.protocol === "tcp" || rule.protocol === "udp";
  const from = ported ? (rule.portFrom ?? null) : null;
  const to = ported && rule.portTo != null && rule.portTo !== rule.portFrom ? rule.portTo : null;
  return JSON.stringify([
    rule.direction,
    rule.protocol,
    [...(rule.ipAddresses ?? [])].map((ip) => ip.toLowerCase()).sort(),
    from,
    to,
  ]);
};

/** Converge a firewall's live rules to exactly `desired`: create what's missing, delete the rest. */
const convergeRules = (firewall: FirewallAttributes, desired: ReadonlyArray<FirewallRuleSpec>) =>
  Effect.gen(function* () {
    const scope = { firewallId: firewall.id, availabilityZone: firewall.availabilityZone };
    const live = yield* Stream.runCollect(Cloud.listFirewallRule.items(scope));
    // Multiset match: each live rule satisfies at most one desired entry.
    const unmatched = [...live];
    const missing: FirewallRuleSpec[] = [];
    for (const rule of desired) {
      const at = unmatched.findIndex((l) => ruleIdentity(l) === ruleIdentity(rule));
      if (at >= 0) unmatched.splice(at, 1);
      else missing.push(rule);
    }
    // Create first, then delete: a changed rule never leaves a gap.
    for (const rule of missing) {
      yield* Cloud.createFirewallRule({ ...scope, ...rule });
    }
    for (const rule of unmatched) {
      yield* Cloud.deleteFirewallRule({ ...scope, id: String(rule.id) }).pipe(
        Effect.catchTag("NotFound", () => Effect.void),
      );
    }
  });

const detach = (firewall: FirewallAttributes, serverIds: ReadonlyArray<string>) =>
  Effect.forEach(
    serverIds,
    (serverId) =>
      Cloud.detachFirewall({
        id: firewall.id,
        serverId,
        availabilityZone: firewall.availabilityZone,
      }).pipe(Effect.catchTag("NotFound", () => Effect.void)),
    { discard: true },
  );

/** Re-read once after a write so the attributes show the rules the actions changed. */
const reread = { until: () => true, timeout: "30 seconds", interval: "1 second" } as const;

export const FirewallProvider = () =>
  crud(Firewall, {
    ops: {
      create: Cloud.createFirewall,
      read: Cloud.getFirewall,
      update: Cloud.updateFirewall,
      delete: Cloud.deleteFirewall,
      list: Cloud.listFirewall,
    },
    key: (firewall) => ({ id: firewall.id }),
    // Ownership: no `metadata`; the generated name identifies it (see the Ownership note in the JSDoc).
    owner: "name",
    // The spec leaves the wire type of `id` open (`unknown`); attributes carry it as a string.
    toAttributes: (firewall) => ({ ...firewall, id: String(firewall.id) }),
    physicalName: { prop: "name" },
    // The name is unique in the organization: a replacement that keeps it frees it first.
    deleteFirst: (news, olds) => news.name !== undefined && news.name === olds.name,
    echo: ["serverIds"],
    inPlace: {
      rules: { set: (firewall, rules) => convergeRules(firewall, rules) },
      serverIds: {
        items: true,
        add: (firewall, serverIds) =>
          Effect.forEach(
            serverIds as ReadonlyArray<string>,
            (serverId) =>
              Cloud.attachFirewall({
                id: firewall.id,
                serverId,
                availabilityZone: firewall.availabilityZone,
              }),
            { discard: true },
          ),
        remove: (firewall, serverIds) => detach(firewall, serverIds),
      },
    },
    wait: { create: reread, update: reread },
    // The name is unique in the organization: an explicit one names the firewall to adopt.
    adoptBy: {
      match: (props) =>
        props.name === undefined ? undefined : (firewall) => firewall.name === props.name,
    },
    beforeDelete: (firewall) =>
      firewall.serverIds !== undefined && firewall.serverIds.length > 0
        ? detach(firewall, firewall.serverIds)
        : Effect.void,
    lookup: {
      match: (lookup, firewall) =>
        "id" in lookup ? String(firewall.id) === lookup.id : firewall.name === lookup.name,
    },
    // A database, cluster or load balancer deleted in the same destroy still holds the
    // firewall for a while (the API answers 409 Conflict): retry, bounded, on that tag only.
    retryDelete: {
      while: (error) => error._tag === "Conflict",
      timeout: "5 minutes",
      interval: "10 seconds",
    },
    stables: ["id", "teamId", "availabilityZone", "createdAt"],
  });
