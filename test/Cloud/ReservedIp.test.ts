import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import { withoutOwner } from "../../src/internal/ownership.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: 120_000,
};
const offlineOnly = { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 };
// A reserved IPv4 address bills: live only with BETTERSTACK_TEST_CLOUD_BILLABLE=1.
const run = test.provider.skipIf(!enabled.cloudBillable);

// Cloud creates need a team. Live runs take it from the token; the offline mock's account is team `t1`.
const team = mode === "offline" ? { teamId: "t1" } : {};

/** The live reserved IP, or `undefined` once it is gone. */
const getIp = (id: string) =>
  sdk(Cloud.getReservedIp({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create, no-op, update, replace, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const ipName = name("reserved-ip");

      // Create
      const created = yield* stack.deploy(
        BetterStack.Cloud.ReservedIp("Ip", {
          ...team,
          type: "ipv4",
          name: ipName,
          ptrRecord: "mail.example.com",
          metadata: { role: "test" },
        }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.type).toEqual("ipv4");
      expect(created.ip).toEqual(expect.any(String));
      expect(created.name).toEqual(ipName);
      expect(created.serverId ?? null).toBeNull();
      const live = yield* getIp(created.id);
      expect(live?.ptrRecord).toEqual("mail.example.com");
      expect(withoutOwner(live?.metadata)).toEqual({ role: "test" });

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(
        BetterStack.Cloud.ReservedIp("Ip", {
          ...team,
          type: "ipv4",
          name: ipName,
          ptrRecord: "mail.example.com",
          metadata: { role: "test" },
        }),
      );
      expect(writes()).toEqual(before);

      // Update in place (reverse DNS and tags); the address stays
      const updated = yield* stack.deploy(
        BetterStack.Cloud.ReservedIp("Ip", {
          ...team,
          type: "ipv4",
          name: ipName,
          ptrRecord: "web.example.com",
          metadata: { role: "ops" },
        }),
      );
      expect(updated.id).toEqual(created.id);
      expect(updated.ip).toEqual(created.ip);
      expect((yield* getIp(created.id))?.ptrRecord).toEqual("web.example.com");
      expect(withoutOwner((yield* getIp(created.id))?.metadata)).toEqual({ role: "ops" });

      // list and lookup (by id, name and address)
      const provider = yield* Provider.findProvider(BetterStack.Cloud.ReservedIp);
      expect((yield* provider.list()).map((ip) => ip.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.ip).toEqual(created.ip);
      expect((yield* provider.lookup!({ name: ipName }))?.id).toEqual(created.id);
      expect((yield* provider.lookup!({ ip: created.ip! }))?.id).toEqual(created.id);

      // Replace via the create-only type, keeping the unique name: the old one goes first.
      const mark = mode === "offline" ? mock.mark() : 0;
      const replaced = yield* stack.deploy(
        BetterStack.Cloud.ReservedIp("Ip", {
          ...team,
          type: "ipv6",
          name: ipName,
          ptrRecord: "web.example.com",
          metadata: { role: "ops" },
        }),
      );
      expect(replaced.id).not.toEqual(created.id);
      expect(replaced.type).toEqual("ipv6");
      expect(yield* getIp(created.id)).toBeUndefined();
      if (mode === "offline") {
        const order = mock
          .requests({ since: mark })
          .filter((r) => r.method === "POST" || r.method === "DELETE")
          .map((r) => r.operationId);
        expect(order).toEqual(["delete_reserved_ip", "create_reserved_ip"]);
      }

      // Delete
      yield* stack.destroy();
      expect(yield* getIp(replaced.id)).toBeUndefined();
    }),
  options,
);

run(
  "a reserved IP deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Cloud.ReservedIp("Oob", { ...team, type: "ipv4", metadata: { a: "1" } }),
      );
      yield* sdk(Cloud.deleteReservedIp({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Cloud.ReservedIp("Oob", { ...team, type: "ipv4", metadata: { a: "2" } }),
      );
      expect(again.id).not.toEqual(first.id);
      expect(withoutOwner((yield* getIp(again.id))?.metadata)).toEqual({ a: "2" });
      yield* stack.destroy();
      expect(yield* getIp(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloudBillable)(
  "an existing reserved IP with the same name and type is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const ipName = name("reserved-ip-adopt");
      const outside = yield* sdk(
        Cloud.createReservedIp({
          ...team,
          type: "ipv4",
          name: ipName,
        } as Cloud.CreateReservedIpRequest),
      );
      const id = String(outside.id);
      const adopted = yield* stack.deploy(
        BetterStack.Cloud.ReservedIp("Adopt", {
          ...team,
          type: "ipv4",
          name: ipName,
          metadata: { owner: "stack" },
        }),
      );
      expect(adopted.id).toEqual(id);
      expect(withoutOwner((yield* getIp(id))?.metadata)).toEqual({ owner: "stack" });
      yield* stack.destroy();
      expect(yield* getIp(id)).toBeUndefined();
    }),
  options,
);

run(
  "an unknown address type fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Cloud.ReservedIp("Bad", { ...team, type: "ipv5" })),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "name and ptrRecord removed from the config are cleared with null",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(
        BetterStack.Cloud.ReservedIp("mail", {
          ...team,
          type: "ipv4",
          name: "mail",
          ptrRecord: "mail.example.com",
          metadata: { role: "mail" },
        }),
      );
      const mark = mock.mark();
      yield* stack.deploy(
        BetterStack.Cloud.ReservedIp("mail", { ...team, type: "ipv4", metadata: { role: "mail" } }),
      );
      const patch = mock.requests({ since: mark }).find((r) => r.method === "PATCH");
      expect(patch?.body).toEqual({ name: null, ptr_record: null });
      const live = yield* getIp(created.id);
      expect(live?.name ?? null).toBeNull();
      expect(live?.ptrRecord ?? null).toBeNull();
      yield* stack.destroy();
    }),
  offlineOnly,
);

test.provider.skipIf(mode !== "offline")(
  "serverId assigns, moves and unassigns in place; delete unassigns and retries ReservationInUse",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const a = mock.seed("cloud", "server", { name: "rip-a", status: "running" }).id;
      const b = mock.seed("cloud", "server", { name: "rip-b", status: "running" }).id;
      const server = { id: a };

      // Assign on create (the documented example)
      const created = yield* stack.deploy(
        BetterStack.Cloud.ReservedIp("web-ip", { ...team, type: "ipv4", serverId: server.id }),
      );
      expect(created.serverId).toEqual(a);
      expect((yield* getIp(created.id))?.serverId).toEqual(a);

      // Move to another server: unassign, then assign
      const mark = mock.mark();
      const moved = yield* stack.deploy(
        BetterStack.Cloud.ReservedIp("web-ip", { ...team, type: "ipv4", serverId: b }),
      );
      expect(moved.id).toEqual(created.id);
      expect(moved.serverId).toEqual(b);
      expect(
        mock
          .requests({ since: mark })
          .filter((r) => r.method !== "GET")
          .map((r) => r.operationId),
      ).toEqual(["unassign_reserved_ip", "assign_reserved_ip"]);

      // Unassign with null
      const unassigned = yield* stack.deploy(
        BetterStack.Cloud.ReservedIp("web-ip", { ...team, type: "ipv4", serverId: null }),
      );
      expect(unassigned.serverId ?? null).toBeNull();

      // Assigned again, then destroyed: unassigned first, and a ReservationInUse is retried.
      yield* stack.deploy(
        BetterStack.Cloud.ReservedIp("web-ip", { ...team, type: "ipv4", serverId: a }),
      );
      mock.failNext(
        { operationId: "delete_reserved_ip" },
        {
          status: 409,
          body: {
            error: { code: "reservation_in_use", message: "The reserved IP is still in use." },
          },
        },
      );
      const destroyMark = mock.mark();
      yield* stack.destroy();
      const ops = mock
        .requests({ since: destroyMark })
        .filter((r) => r.method !== "GET")
        .map((r) => `${r.operationId}:${r.status}`);
      expect(ops).toEqual([
        "unassign_reserved_ip:202",
        "delete_reserved_ip:409",
        "delete_reserved_ip:204",
      ]);
      expect(yield* getIp(created.id)).toBeUndefined();
    }),
  offlineOnly,
);

test.provider.skipIf(mode !== "offline")(
  "the documented examples plan as creates",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = { id: mock.seed("cloud", "server", { name: "doc", status: "running" }).id };
      const plan = yield* stack.plan(
        Effect.gen(function* () {
          const ip = yield* BetterStack.Cloud.ReservedIp("ingress", {
            type: "ipv4",
          });
          yield* BetterStack.Cloud.ReservedIp("mail", {
            type: "ipv4",
            name: "mail",
            ptrRecord: "mail.example.com",
            metadata: { role: "mail" },
          });
          yield* BetterStack.Cloud.ReservedIp("web-ip", {
            type: "ipv4",
            serverId: server.id,
          });
          return ip;
        }),
      );
      expect(Object.keys(plan.resources).sort()).toEqual(["ingress", "mail", "web-ip"]);
      expect(new Set(Object.values(plan.resources).map((r) => r.action))).toEqual(
        new Set(["create"]),
      );
      // The JSDoc lookup example, type-checked only: a lookup resolves during a deploy
      // (see the list and lookup cases above), and this id doesn't exist.
      void BetterStack.Cloud.ReservedIp.lookup({ ip: "203.0.113.7" });
    }),
  offlineOnly,
);
