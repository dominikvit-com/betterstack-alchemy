import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as BetterStack from "../../src/index.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: 120_000,
};
const run = test.provider.skipIf(!enabled.cloud);

// Cloud creates need a team. Live runs take it from the token; the offline mock's account is team `t1`.
const team = mode === "offline" ? { teamId: "t1" } : {};

/** The firewall's rules (empty once the firewall is gone). */
const rulesOf = (firewallId: string) =>
  sdk(Stream.runCollect(Cloud.listFirewallRule.items({ firewallId }))).pipe(
    Effect.catchTag("NotFound", () => Effect.succeed([] as Cloud.FirewallRule[])),
  );

/** One live rule, or `undefined` once it is gone. */
const getRule = (firewallId: string, id: string) =>
  rulesOf(firewallId).pipe(Effect.map((rules) => rules.find((r) => String(r.id) === id)));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create, no-op, replace, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const program = (portFrom: number, portTo?: number) =>
        Effect.gen(function* () {
          const firewall = yield* BetterStack.Cloud.Firewall("web", {
            ...team,
            name: name("firewall-rule-parent"),
          });
          const rule = yield* BetterStack.Cloud.FirewallRule("ssh", {
            firewallId: firewall.id,
            direction: "inbound",
            protocol: "tcp",
            portFrom,
            ...(portTo === undefined ? {} : { portTo }),
            ipAddresses: ["0.0.0.0/0", "::/0"],
          });
          return { firewall, rule };
        });

      // Create
      const { firewall, rule } = yield* stack.deploy(program(22));
      expect(rule.id).toEqual(expect.any(String));
      expect(rule.firewallId).toEqual(firewall.id);
      expect(rule.portFrom).toEqual(22);
      expect(rule.direction).toEqual("inbound");
      const live = yield* getRule(firewall.id, rule.id);
      expect(live?.protocol).toEqual("tcp");
      expect(live?.ipAddresses).toEqual(["0.0.0.0/0", "::/0"]);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(program(22));
      expect(writes()).toEqual(before);

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.FirewallRule);
      const listed = yield* provider.list();
      // Every listed rule knows its firewall (the live API doesn't return `firewall_id`).
      expect(listed.find((r) => r.id === rule.id)?.firewallId).toEqual(firewall.id);
      const found = yield* provider.lookup!({ firewallId: firewall.id, id: rule.id });
      expect(found?.portFrom).toEqual(22);
      expect(found?.firewallId).toEqual(firewall.id);

      // No update endpoint: a changed port replaces the rule, new one first.
      const mark = mode === "offline" ? mock.mark() : 0;
      const replaced = yield* stack.deploy(program(2200, 2299));
      expect(replaced.rule.id).not.toEqual(rule.id);
      expect(replaced.firewall.id).toEqual(firewall.id);
      expect((yield* getRule(firewall.id, replaced.rule.id))?.portTo).toEqual(2299);
      expect(yield* getRule(firewall.id, rule.id)).toBeUndefined();
      if (mode === "offline") {
        const order = mock
          .requests({ since: mark })
          .filter((r) => r.method !== "GET")
          .map((r) => r.operationId);
        expect(order).toEqual(["create_firewall_rule", "delete_firewall_rule"]);
      }

      // Delete
      yield* stack.destroy();
      expect(yield* getRule(firewall.id, replaced.rule.id)).toBeUndefined();
    }),
  options,
);

run(
  "a rule deleted out of band does not block the next change",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const program = (portFrom: number) =>
        Effect.gen(function* () {
          const firewall = yield* BetterStack.Cloud.Firewall("oob", {
            ...team,
            name: name("firewall-rule-oob"),
          });
          return yield* BetterStack.Cloud.FirewallRule("rule", {
            firewallId: firewall.id,
            direction: "inbound",
            protocol: "udp",
            portFrom,
            ipAddresses: ["10.0.0.0/8"],
          });
        });
      const first = yield* stack.deploy(program(53));
      yield* sdk(Cloud.deleteFirewallRule({ firewallId: first.firewallId, id: first.id }));
      // The replacement's delete of the old rule finds it gone and counts that as deleted.
      const again = yield* stack.deploy(program(54));
      expect(again.id).not.toEqual(first.id);
      expect((yield* getRule(again.firewallId, again.id))?.portFrom).toEqual(54);
      yield* stack.destroy();
      expect(yield* getRule(again.firewallId, again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloud)(
  "rules have no natural key, so --adopt creates its own rule",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const firewall = yield* sdk(
        Cloud.createFirewall({
          ...team,
          name: name("firewall-rule-adopt"),
        } as Cloud.CreateFirewallRequest),
      );
      const firewallId = String(firewall.id);
      const spec = {
        direction: "inbound" as const,
        protocol: "tcp" as const,
        portFrom: 8443,
        ipAddresses: ["192.0.2.0/24"],
      };
      const outside = yield* sdk(Cloud.createFirewallRule({ firewallId, ...spec }));
      const rule = yield* stack.deploy(
        BetterStack.Cloud.FirewallRule("rule", { firewallId, ...spec }),
      );
      expect(rule.id).not.toEqual(String(outside.id));
      expect((yield* rulesOf(firewallId)).filter((r) => r.portFrom === 8443).length).toEqual(2);
      yield* stack.destroy();
      expect(yield* getRule(firewallId, rule.id)).toBeUndefined();
      expect(yield* getRule(firewallId, String(outside.id))).toBeDefined();
      yield* sdk(Cloud.deleteFirewall({ id: firewallId }));
    }),
  options,
);

run(
  "a port out of range fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Offline, the mock enforces the documented "from `0` to `65535`" itself. (The live API
      // does NOT validate "in CIDR notation": it stored `ip_addresses: ["not-an-address"]`.)
      const error = yield* Effect.flip(
        stack.deploy(
          Effect.gen(function* () {
            const firewall = yield* BetterStack.Cloud.Firewall("bad-parent", {
              ...team,
              name: name("firewall-rule-bad"),
            });
            return yield* BetterStack.Cloud.FirewallRule("bad", {
              firewallId: firewall.id,
              direction: "inbound",
              protocol: "tcp",
              portFrom: 70000,
              ipAddresses: ["0.0.0.0/0"],
            });
          }),
        ),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "the documented examples plan as creates",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const plan = yield* stack.plan(
        Effect.gen(function* () {
          const firewall = yield* BetterStack.Cloud.Firewall("web", { name: "web-public" });
          yield* BetterStack.Cloud.FirewallRule("ssh", {
            firewallId: firewall.id,
            direction: "inbound",
            protocol: "tcp",
            portFrom: 22,
            ipAddresses: ["0.0.0.0/0", "::/0"],
          });
          yield* BetterStack.Cloud.FirewallRule("app-ports", {
            firewallId: firewall.id,
            direction: "inbound",
            protocol: "tcp",
            portFrom: 8000,
            portTo: 8099,
            ipAddresses: ["10.0.0.0/8"],
          });
          yield* BetterStack.Cloud.FirewallRule("icmp", {
            firewallId: firewall.id,
            direction: "inbound",
            protocol: "icmp",
            portFrom: 0,
            ipAddresses: ["0.0.0.0/0"],
          });
        }),
      );
      expect(Object.keys(plan.resources).sort()).toEqual(["app-ports", "icmp", "ssh", "web"]);
      expect(new Set(Object.values(plan.resources).map((r) => r.action))).toEqual(
        new Set(["create"]),
      );
      // The JSDoc lookup example, type-checked only: a lookup resolves during a deploy
      // (see the list and lookup cases above), and this id doesn't exist.
      void BetterStack.Cloud.FirewallRule.lookup({
        firewallId: "6f1c0a52-5d4e-4bb1-9b8e-0c1a2b3c4d5e",
        id: "0d9f6c1e-2a3b-4c5d-8e9f-a0b1c2d3e4f5",
      });
    }),
  { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 },
);
