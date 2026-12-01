import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });

// Each test holds a collector, which holds a source (plan quota): live, one at a time.
const options = {
  tags: ["provider:betterstack:telemetry", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
  exclusive: mode === "live" ? "betterstack-telemetry-source" : false,
};
const offlineOptions = { tags: ["provider:betterstack:telemetry", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(!enabled.telemetry);
const offline = test.provider.skipIf(mode !== "offline");

/** The live target, or `undefined` once it (or its collector) is gone. */
const getTarget = (collectorId: string, id: string) =>
  sdk(Telemetry.getCollectorTarget({ collectorId, id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** A collector (two, for a move) and a target on it. */
const withTarget = (
  tag: string,
  target: Omit<BetterStack.Telemetry.CollectorTargetProps, "collectorId">,
  on: "first" | "second" = "first",
) =>
  Effect.gen(function* () {
    const collector = yield* BetterStack.Telemetry.Collector("db-hosts", {
      name: name(`collector-for-targets-${tag}`),
      platform: "docker",
    });
    const other =
      tag === "move"
        ? yield* BetterStack.Telemetry.Collector("other-hosts", {
            name: name(`collector-for-targets-${tag}-other`),
            platform: "docker",
          })
        : collector;
    return yield* BetterStack.Telemetry.CollectorTarget("orders-db", {
      collectorId: (on === "second" ? other : collector).id,
      ...target,
    });
  });

// The JSDoc example: a Postgres target with credentials.
const postgres = (password: string, port = 5432) => ({
  kind: "postgres",
  host: "orders-db.internal",
  port,
  username: "metrics",
  password: Redacted.make(password),
  sslMode: "require",
});

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create: the password is write-only
      const created = yield* stack.deploy(withTarget("main", postgres("first-password")));
      expect(created.id).toEqual(expect.any(String));
      expect(created.collectorId).toEqual(expect.any(String));
      expect(created.kind).toEqual("postgres");
      expect("password" in created).toEqual(false);
      const live = yield* getTarget(created.collectorId, created.id);
      expect(live?.host).toEqual("orders-db.internal");
      expect(live?.username).toEqual("metrics");

      // No-op redeploy (write-only password included): no write
      const before = writes();
      yield* stack.deploy(withTarget("main", postgres("first-password")));
      expect(writes()).toEqual(before);

      // Update in place: a new password is sent, the port changes
      const mark = mode === "offline" ? mock.mark() : 0;
      const updated = yield* stack.deploy(withTarget("main", postgres("second-password", 6432)));
      expect(updated.id).toEqual(created.id);
      expect((yield* getTarget(created.collectorId, created.id))?.port).toEqual(6432);
      if (mode === "offline") {
        const patch = mock.requests({ since: mark }).find((r) => r.method === "PATCH");
        expect(patch?.body).toEqual({ port: 6432, password: "second-password" });
      }

      // list (every collector's targets) and lookup
      const provider = yield* Provider.findProvider(BetterStack.Telemetry.CollectorTarget);
      const listed = yield* provider.list();
      expect(listed.find((t) => t.id === created.id)?.collectorId).toEqual(created.collectorId);
      const found = yield* provider.lookup!({ collectorId: created.collectorId, id: created.id });
      expect(found?.port).toEqual(6432);

      // Delete
      yield* stack.destroy();
      expect(yield* getTarget(created.collectorId, created.id)).toBeUndefined();
    }),
  options,
);

run(
  "a target deleted out of band is created again (the Prometheus example)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const prometheus = (endpoint: string) => ({
        kind: "prometheus",
        host: "api.internal",
        service: "api",
        endpoint,
      });
      const first = yield* stack.deploy(
        withTarget("oob", prometheus("http://api.internal:9090/metrics")),
      );
      yield* sdk(Telemetry.deleteCollectorTarget({ collectorId: first.collectorId, id: first.id }));
      const again = yield* stack.deploy(
        withTarget("oob", prometheus("http://api.internal:9091/metrics")),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getTarget(again.collectorId, again.id))?.endpoint).toEqual(
        "http://api.internal:9091/metrics",
      );
      yield* stack.destroy();
    }),
  options,
);

run(
  "an unknown kind fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(withTarget("bad", { kind: "not-a-kind", host: "db.internal" })),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

offline(
  "changing kind or collector replaces the target; removing the password clears it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(withTarget("move", postgres("pw")));
      const mysql = {
        kind: "mysql",
        host: "orders-db.internal",
        port: 3306,
        username: "metrics",
        password: Redacted.make("pw"),
        tls: "preferred",
      };
      const second = yield* stack.deploy(withTarget("move", mysql));
      expect(second.id).not.toEqual(first.id);
      expect(yield* getTarget(first.collectorId, first.id)).toBeUndefined();

      const third = yield* stack.deploy(withTarget("move", mysql, "second"));
      expect(third.collectorId).not.toEqual(second.collectorId);
      expect(yield* getTarget(second.collectorId, second.id)).toBeUndefined();

      const mark = mock.mark();
      const { password: _, ...withoutPassword } = mysql;
      yield* stack.deploy(withTarget("move", withoutPassword, "second"));
      const patch = mock.requests({ since: mark }).find((r) => r.method === "PATCH");
      expect(patch?.body).toEqual({ password: null });
      yield* stack.destroy();
    }),
  offlineOptions,
);
