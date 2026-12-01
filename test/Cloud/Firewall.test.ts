import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, isolated, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: 120_000,
};
const offlineOnly = { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(!enabled.cloud);

// Cloud creates need a team. Live runs take it from the token; the offline mock's account is team `t1`.
const team = mode === "offline" ? { teamId: "t1" } : {};

const ANY = ["0.0.0.0/0", "::/0"];
const SSH = { direction: "inbound", protocol: "tcp", portFrom: 22, ipAddresses: ANY } as const;
const HTTPS = { direction: "inbound", protocol: "tcp", portFrom: 443, ipAddresses: ANY } as const;
const OUT = { direction: "outbound", protocol: "any", portFrom: 0, ipAddresses: ANY } as const;

/** The live firewall, or `undefined` once it is gone. */
const getFirewall = (id: string) =>
  sdk(Cloud.getFirewall({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** The firewall's rules as `direction/protocol/port` strings, sorted. */
const ruleSummary = (id: string) =>
  sdk(Stream.runCollect(Cloud.listFirewallRule.items({ firewallId: id }))).pipe(
    Effect.map((rules) =>
      rules
        .map((r) =>
          r.protocol === "tcp" || r.protocol === "udp"
            ? `${r.direction}/${r.protocol}/${r.portFrom}`
            : `${r.direction}/${r.protocol}`,
        )
        .sort(),
    ),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const firewallName = name("firewall");

      // Create with inline rules: exactly these rules, the API's default outbound rule replaced.
      const created = yield* stack.deploy(
        BetterStack.Cloud.Firewall("Web", { ...team, name: firewallName, rules: [SSH, OUT] }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(firewallName);
      expect(created.availabilityZone).toEqual(expect.any(String));
      expect((yield* getFirewall(created.id))?.name).toEqual(firewallName);
      expect(yield* ruleSummary(created.id)).toEqual(["inbound/tcp/22", "outbound/any"]);
      // The attributes were re-read after the rules were created.
      expect(created.rules?.length).toEqual(2);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(
        BetterStack.Cloud.Firewall("Web", { ...team, name: firewallName, rules: [SSH, OUT] }),
      );
      expect(writes()).toEqual(before);

      // Update in place: rename, and swap SSH for HTTPS (the outbound rule is kept as is)
      const outboundId = (yield* sdk(
        Stream.runCollect(Cloud.listFirewallRule.items({ firewallId: created.id })),
      )).find((r) => r.direction === "outbound")?.id;
      const renamed = `${firewallName}-renamed`;
      const updated = yield* stack.deploy(
        BetterStack.Cloud.Firewall("Web", { ...team, name: renamed, rules: [HTTPS, OUT] }),
      );
      expect(updated.id).toEqual(created.id);
      expect((yield* getFirewall(created.id))?.name).toEqual(renamed);
      expect(yield* ruleSummary(created.id)).toEqual(["inbound/tcp/443", "outbound/any"]);
      const outboundAfter = (yield* sdk(
        Stream.runCollect(Cloud.listFirewallRule.items({ firewallId: created.id })),
      )).find((r) => r.direction === "outbound")?.id;
      expect(outboundAfter).toEqual(outboundId);
      expect(updated.rules?.map((r) => r.portFrom).sort()).toEqual([0, 443]);

      // list and lookup (by id and by name)
      const provider = yield* Provider.findProvider(BetterStack.Cloud.Firewall);
      expect((yield* provider.list()).map((firewall) => firewall.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.name).toEqual(renamed);
      expect((yield* provider.lookup!({ name: renamed }))?.id).toEqual(created.id);

      // Delete
      yield* stack.destroy();
      expect(yield* getFirewall(created.id)).toBeUndefined();
    }),
  options,
);

run(
  "without inline rules the firewall keeps the rules it has",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const firewall = yield* stack.deploy(
        BetterStack.Cloud.Firewall("Plain", { ...team, name: name("firewall-plain") }),
      );
      const rulesBefore = yield* ruleSummary(firewall.id);
      // The API adds an allow-all outbound rule to every new firewall (the mock too).
      expect(rulesBefore).toEqual(["outbound/any"]);
      yield* stack.deploy(
        BetterStack.Cloud.Firewall("Plain", { ...team, name: name("firewall-plain-2") }),
      );
      expect(yield* ruleSummary(firewall.id)).toEqual(rulesBefore);
      yield* stack.destroy();
      expect(yield* getFirewall(firewall.id)).toBeUndefined();
    }),
  options,
);

run(
  "a firewall deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Cloud.Firewall("Oob", { ...team, name: name("firewall-oob"), rules: [SSH] }),
      );
      yield* sdk(Cloud.deleteFirewall({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Cloud.Firewall("Oob", {
          ...team,
          name: name("firewall-oob"),
          rules: [SSH, HTTPS],
        }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getFirewall(again.id))?.name).toEqual(name("firewall-oob"));
      expect(yield* ruleSummary(again.id)).toEqual(["inbound/tcp/22", "inbound/tcp/443"]);
      yield* stack.destroy();
      expect(yield* getFirewall(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloud)(
  "an existing firewall with the same name is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const firewallName = name("firewall-adopt");
      const outside = yield* sdk(
        Cloud.createFirewall({ ...team, name: firewallName } as Cloud.CreateFirewallRequest),
      );
      const id = String(outside.id);
      const adopted = yield* stack.deploy(
        BetterStack.Cloud.Firewall("Adopt", { ...team, name: firewallName, rules: [SSH] }),
      );
      expect(adopted.id).toEqual(id);
      expect(yield* ruleSummary(id)).toEqual(["inbound/tcp/22"]);
      yield* stack.destroy();
      expect(yield* getFirewall(id)).toBeUndefined();
    }),
  options,
);

run(
  "a rejected create fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The live API answers "Name can't be blank"; the manual spec has no `minLength`, so
      // offline the mock is told to refuse it. (A 300-character name gets a 500 live, not a 422.)
      if (mode === "offline") mock.failNext({ operationId: "create_firewall" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Cloud.Firewall("Bad", { ...team, name: "" })),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "replace via teamId creates a new firewall and deletes the old one",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Cloud.Firewall("Team", { teamId: "t1", rules: [SSH] }),
      );
      const second = yield* stack.deploy(
        BetterStack.Cloud.Firewall("Team", { teamId: "t2", rules: [SSH] }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.name).not.toEqual(first.name);
      expect(mock.get("cloud", "firewall", second.id)?.attributes.team_id).toEqual("t2");
      expect(yield* getFirewall(first.id)).toBeUndefined();
      yield* stack.destroy();
      expect(yield* getFirewall(second.id)).toBeUndefined();
    }),
  offlineOnly,
);

test.provider.skipIf(mode !== "offline")(
  "serverIds attach and detach through their action endpoints",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const a = mock.seed("cloud", "server", { name: "fw-a", status: "running" }).id;
      const b = mock.seed("cloud", "server", { name: "fw-b", status: "running" }).id;
      const firewallsOf = (server: string) =>
        mock.get("cloud", "server", server)?.attributes.firewall_ids ?? [];

      const server = { id: a };
      const created = yield* stack.deploy(
        BetterStack.Cloud.Firewall("app", {
          ...team,
          rules: [
            {
              direction: "inbound",
              protocol: "tcp",
              portFrom: 80,
              portTo: 443,
              ipAddresses: ["0.0.0.0/0"],
            },
          ],
          serverIds: [server.id],
        }),
      );
      expect(created.serverIds).toEqual([a]);
      expect(firewallsOf(a)).toEqual([created.id]);
      expect(yield* ruleSummary(created.id)).toEqual(["inbound/tcp/80"]);

      const swapped = yield* stack.deploy(
        BetterStack.Cloud.Firewall("app", {
          ...team,
          rules: [
            {
              direction: "inbound",
              protocol: "tcp",
              portFrom: 80,
              portTo: 443,
              ipAddresses: ["0.0.0.0/0"],
            },
          ],
          serverIds: [b],
        }),
      );
      expect(swapped.serverIds).toEqual([b]);
      expect(firewallsOf(a)).toEqual([]);
      expect(firewallsOf(b)).toEqual([created.id]);
      const actions = mock
        .requests()
        .filter((r) => r.path.includes(`/firewalls/${created.id}/attach`));
      expect(actions.map((r) => r.method)).toEqual(["POST", "POST", "DELETE"]);

      // Destroy detaches first.
      yield* stack.destroy();
      expect(firewallsOf(b)).toEqual([]);
      expect(yield* getFirewall(created.id)).toBeUndefined();
    }),
  offlineOnly,
);

test.provider.skipIf(mode !== "offline")(
  "the documented examples plan as creates",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = { id: mock.seed("cloud", "server", { name: "doc", status: "running" }).id };
      const examples = [
        Effect.gen(function* () {
          const web = yield* BetterStack.Cloud.Firewall("web", {
            rules: [
              {
                direction: "inbound",
                protocol: "tcp",
                portFrom: 22,
                ipAddresses: ["0.0.0.0/0", "::/0"],
              },
              {
                direction: "inbound",
                protocol: "tcp",
                portFrom: 443,
                ipAddresses: ["0.0.0.0/0", "::/0"],
              },
              {
                direction: "outbound",
                protocol: "any",
                portFrom: 0,
                ipAddresses: ["0.0.0.0/0", "::/0"],
              },
            ],
          });
          return web;
        }),
        Effect.gen(function* () {
          const firewall = yield* BetterStack.Cloud.Firewall("web", { name: "web-public" });
          yield* BetterStack.Cloud.FirewallRule("ssh", {
            firewallId: firewall.id,
            direction: "inbound",
            protocol: "tcp",
            portFrom: 22,
            ipAddresses: ["0.0.0.0/0", "::/0"],
          });
        }),
        Effect.gen(function* () {
          yield* BetterStack.Cloud.Firewall("app", {
            rules: [
              {
                direction: "inbound",
                protocol: "tcp",
                portFrom: 80,
                portTo: 443,
                ipAddresses: ["0.0.0.0/0"],
              },
            ],
            serverIds: [server.id],
          });
        }),
      ];
      const plans = [];
      for (const example of examples) plans.push(yield* stack.plan(example));
      expect(plans.map((plan) => Object.keys(plan.resources).sort())).toEqual([
        ["web"],
        ["ssh", "web"],
        ["app"],
      ]);
      for (const plan of plans) {
        expect(Object.values(plan.resources).map((r) => r.action)).not.toContain("update");
        expect(new Set(Object.values(plan.resources).map((r) => r.action))).toEqual(
          new Set(["create"]),
        );
      }
      // The JSDoc lookup example, type-checked only: a lookup resolves during a deploy
      // (see the list and lookup cases above), and this id doesn't exist.
      void BetterStack.Cloud.Firewall.lookup({ name: "web-public" });
    }),
  offlineOnly,
);

const held = isolated("held");
const heldTest = Test.make({
  providers: held
    .providers()
    .pipe(
      Layer.provide(
        Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } }),
      ),
    ),
}).test;

heldTest.provider.skipIf(mode !== "offline")(
  "a delete refused while a just-deleted database still holds it (409) is retried, bounded",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(
        BetterStack.Cloud.Firewall("Held", { teamId: "t1", name: name("firewall-held") }),
      );
      held.mock.failNext({ operationId: "delete_firewall" }, { status: 409, times: 2 });
      yield* stack.destroy();
      const deletes = held.mock
        .requests({ operationId: "delete_firewall" })
        .filter((r) => r.path.endsWith(`/${created.id}`));
      expect(deletes.map((r) => r.status)).toEqual([409, 409, 204]);
    }),
  { tags: ["provider:betterstack:cloud", "unit"], timeout: 30_000 },
);
