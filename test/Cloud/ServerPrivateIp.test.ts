/**
 * `Cloud.ServerPrivateIp` offline: it needs a server (live coverage is in
 * `test/Cloud/live/SharedServer.live.test.ts`). The server is seeded into
 * the mock, attached to a network created through the SDK.
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as BetterStack from "../../src/index.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const options = { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(mode !== "offline");
const team = { teamId: "t1" };

/** A network and a server attached to it. */
const setup = (label: string, prefix: string) =>
  Effect.gen(function* () {
    const network = String(
      (yield* sdk(
        Cloud.createNetwork({
          ...team,
          name: name(`pip-net-${label}`),
          ipPrefix: prefix,
          ipPrefixLength: 24,
        }),
      )).id,
    );
    const server = mock.seed("cloud", "server", {
      name: name(`pip-server-${label}`),
      status: "running",
      team_id: "t1",
      network_ids: [network],
    }).id;
    return { network, server };
  });

const getIp = (serverId: string, id: string) =>
  sdk(
    Cloud.listServerPrivateIp.items({ serverId }).pipe(
      Stream.filter((ip) => String(ip.id) === id),
      Stream.runHead,
    ),
  ).pipe(
    Effect.map((head) => (head._tag === "Some" ? head.value : undefined)),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );
const writes = () => mock.requests().filter((r) => r.method !== "GET").length;

run(
  "create, no-op, replace, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { network, server } = yield* setup("main", "10.81.0.0");
      const created = yield* stack.deploy(
        BetterStack.Cloud.ServerPrivateIp("web-ip", {
          serverId: server,
          networkId: network,
          ipAddress: "10.81.0.5",
        }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.serverId).toEqual(server);
      expect(created.ipAddress).toEqual("10.81.0.5");
      expect((yield* getIp(server, created.id))?.ipAddress).toEqual("10.81.0.5");

      const before = writes();
      yield* stack.deploy(
        BetterStack.Cloud.ServerPrivateIp("web-ip", {
          serverId: server,
          networkId: network,
          ipAddress: "10.81.0.5",
        }),
      );
      expect(writes()).toEqual(before);

      // No update endpoint: a new address replaces it.
      const replaced = yield* stack.deploy(
        BetterStack.Cloud.ServerPrivateIp("web-ip", {
          serverId: server,
          networkId: network,
          ipAddress: "10.81.0.6",
        }),
      );
      expect(replaced.id).not.toEqual(created.id);
      expect(yield* getIp(server, created.id)).toBeUndefined();
      expect((yield* getIp(server, replaced.id))?.ipAddress).toEqual("10.81.0.6");

      const provider = yield* Provider.findProvider(BetterStack.Cloud.ServerPrivateIp);
      expect((yield* provider.list()).map((ip) => ip.id)).toContain(replaced.id);
      expect((yield* provider.lookup!({ serverId: server, id: replaced.id }))?.ipAddress).toEqual(
        "10.81.0.6",
      );

      yield* stack.destroy();
      expect(yield* getIp(server, replaced.id)).toBeUndefined();
    }),
  options,
);

run(
  "an address deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { network, server } = yield* setup("oob", "10.82.0.0");
      const first = yield* stack.deploy(
        BetterStack.Cloud.ServerPrivateIp("ip", { serverId: server, networkId: network }),
      );
      yield* sdk(Cloud.deleteServerPrivateIp({ serverId: server, id: first.id }));
      // A no-op redeploy reads nothing (engine behavior), so change the props; with no update
      // endpoint that is a replace, whose delete of the already-gone address succeeds.
      const again = yield* stack.deploy(
        BetterStack.Cloud.ServerPrivateIp("ip", {
          serverId: server,
          networkId: network,
          ipAddress: "10.82.0.9",
        }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getIp(server, again.id))?.ipAddress).toEqual("10.82.0.9");
      yield* stack.destroy();
    }),
  options,
);

run(
  "gone with its server: a deleted server takes the address with it, and destroy succeeds",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { network, server } = yield* setup("parent", "10.83.0.0");
      const ip = yield* stack.deploy(
        BetterStack.Cloud.ServerPrivateIp("ip", { serverId: server, networkId: network }),
      );
      mock.remove("cloud", "server", server);
      expect(yield* getIp(server, ip.id)).toBeUndefined();
      yield* stack.destroy();
    }),
  options,
);

run(
  "a network the server isn't attached to fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { server } = yield* setup("bad", "10.84.0.0");
      const loose = String(
        (yield* sdk(
          Cloud.createNetwork({
            ...team,
            name: name("pip-net-loose"),
            ipPrefix: "10.85.0.0",
            ipPrefixLength: 24,
          }),
        )).id,
      );
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.ServerPrivateIp("ip", { serverId: server, networkId: loose }),
        ),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

run(
  "moving a fixed address to another server on the same network deletes the old one first (finding Y4)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { network, server } = yield* setup("move-a", "10.83.0.0");
      const other = mock.seed("cloud", "server", {
        name: name("pip-server-move-b"),
        status: "running",
        team_id: "t1",
        network_ids: [network],
      }).id;
      const first = yield* stack.deploy(
        BetterStack.Cloud.ServerPrivateIp("moving-ip", {
          serverId: server,
          networkId: network,
          ipAddress: "10.83.0.9",
        }),
      );
      const moved = yield* stack.deploy(
        BetterStack.Cloud.ServerPrivateIp("moving-ip", {
          serverId: other,
          networkId: network,
          ipAddress: "10.83.0.9",
        }),
      );
      expect(moved.serverId).toEqual(other);
      expect(moved.ipAddress).toEqual("10.83.0.9");
      expect(yield* getIp(server, first.id)).toBeUndefined();
      yield* stack.destroy();
    }),
  options,
);
