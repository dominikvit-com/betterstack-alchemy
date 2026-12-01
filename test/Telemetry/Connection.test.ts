import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });

const options = {
  tags: ["provider:betterstack:telemetry", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
};
const run = test.provider.skipIf(!enabled.telemetry);

/** The team whose data the connection reaches: the live test team, or the mock's. */
const team = mode === "live" ? (process.env.BETTERSTACK_TEAM_ID ?? "") : "t1";

/** The live connection, or `undefined` once it is gone. */
const getConnection = (id: string) =>
  sdk(Telemetry.getConnection({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

// No `validUntil`: the credential expires one hour after it's created, so
// nothing long-lived is left even if a run is interrupted.
const clickhouse = (note: string) => ({
  clientType: "clickhouse",
  teamIds: [team],
  ipAllowlist: ["203.0.113.0/24"],
  note,
});

run(
  "create keeps the one-time password; no-op; every change replaces; list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const note = name("connection");

      // Create: the password comes back once, in the create response
      const { sql: created, env } = yield* stack.deploy(
        Effect.gen(function* () {
          const sql = yield* BetterStack.Telemetry.Connection("Analytics", clickhouse(note));
          const env = {
            CLICKHOUSE_HOST: sql.host,
            CLICKHOUSE_USER: sql.username,
            CLICKHOUSE_PASSWORD: sql.password,
          };
          return { sql, env };
        }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.clientType).toEqual("clickhouse");
      expect(created.teamIds).toEqual([team]);
      expect(Redacted.isRedacted(created.password)).toEqual(true);
      expect(Redacted.isRedacted(env.CLICKHOUSE_PASSWORD)).toEqual(true);
      expect(env.CLICKHOUSE_USER).toEqual(created.username);
      const live = yield* getConnection(created.id);
      expect(live?.note).toEqual(note);

      // No-op redeploy: nothing is written, and the password is still there
      const before = writes();
      const again = yield* stack.deploy(
        BetterStack.Telemetry.Connection("Analytics", clickhouse(note)),
      );
      expect(writes()).toEqual(before);
      expect(again.id).toEqual(created.id);
      expect(Redacted.value(again.password as Redacted.Redacted<string>)).toEqual(
        Redacted.value(created.password as Redacted.Redacted<string>),
      );

      // list and lookup (a looked-up connection has no password)
      const provider = yield* Provider.findProvider(BetterStack.Telemetry.Connection);
      expect((yield* provider.list()).map((c) => c.id)).toContain(created.id);
      const found = yield* provider.lookup!({ id: created.id });
      expect(found?.note).toEqual(note);

      // Any change replaces it (no update endpoint): new credentials
      const replaced = yield* stack.deploy(
        BetterStack.Telemetry.Connection("Analytics", clickhouse(`${note}-replaced`)),
      );
      expect(replaced.id).not.toEqual(created.id);
      expect(replaced.note).toEqual(`${note}-replaced`);
      expect(yield* getConnection(created.id)).toBeUndefined();

      // Delete
      yield* stack.destroy();
      expect(yield* getConnection(replaced.id)).toBeUndefined();
    }),
  options,
);

run(
  "a connection deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const note = name("connection-oob");
      const first = yield* stack.deploy(BetterStack.Telemetry.Connection("Oob", clickhouse(note)));
      yield* sdk(Telemetry.deleteConnection({ id: first.id }));
      // A changed prop makes the engine reconcile (a replace here), which creates it.
      const again = yield* stack.deploy(
        BetterStack.Telemetry.Connection("Oob", clickhouse(`${note}-again`)),
      );
      expect(again.id).not.toEqual(first.id);
      expect(Redacted.isRedacted(again.password)).toEqual(true);
      expect((yield* getConnection(again.id))?.note).toEqual(`${note}-again`);
      yield* stack.destroy();
      expect(yield* getConnection(again.id)).toBeUndefined();
    }),
  options,
);

/** A source and a Grafana connection to its cluster, in one stack. */
const sourceWithGrafana = (sourceName: string, platform: string, note: string) =>
  Effect.gen(function* () {
    const source = yield* BetterStack.Telemetry.Source("App", { name: sourceName, platform });
    const grafana = yield* BetterStack.Telemetry.Connection("Grafana", {
      clientType: "grafana",
      cluster: source.cluster,
      teamIds: [team],
      note,
    });
    return { source, grafana };
  });

run(
  "a connection follows a source replaced in the same deploy; an in-place source change leaves it alone",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const sourceName = name("connection-source");
      const note = name("connection-grafana");
      const first = yield* stack.deploy(sourceWithGrafana(sourceName, "http", note));

      // Renaming the source is in place: its cluster is known at plan time, nothing replaces.
      const renamed = yield* stack.deploy(sourceWithGrafana(`${sourceName}-2`, "http", note));
      expect(renamed.source.id).toEqual(first.source.id);
      expect(renamed.grafana.id).toEqual(first.grafana.id);

      // A new platform replaces the source: its cluster is unknown until it exists, so the
      // connection is replaced (never planned as an update that keeps the old one).
      const moved = yield* stack.deploy(sourceWithGrafana(`${sourceName}-2`, "vector", note));
      expect(moved.source.id).not.toEqual(first.source.id);
      expect(moved.grafana.id).not.toEqual(first.grafana.id);
      expect(yield* getConnection(first.grafana.id)).toBeUndefined();
      yield* stack.destroy();
      expect(yield* getConnection(moved.grafana.id)).toBeUndefined();
    }),
  options,
);

run(
  "adding validUntil: null replaces the expiring connection with one that never expires",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const note = name("connection-forever");
      const expiring = yield* stack.deploy(
        BetterStack.Telemetry.Connection("Forever", clickhouse(note)),
      );
      // `null` (never expires) is not the same as leaving it out (expires after an hour).
      const forever = yield* stack.deploy(
        BetterStack.Telemetry.Connection("Forever", { ...clickhouse(note), validUntil: null }),
      );
      expect(forever.id).not.toEqual(expiring.id);
      if (mode === "offline") {
        const sent = mock.requests({ operationId: "create_connection" }).at(-1)?.body;
        expect((sent as Record<string, unknown>).valid_until).toBeNull();
      }
      // And unchanged, it stays.
      const again = yield* stack.deploy(
        BetterStack.Telemetry.Connection("Forever", { ...clickhouse(note), validUntil: null }),
      );
      expect(again.id).toEqual(forever.id);
      yield* stack.destroy();
    }),
  options,
);

run(
  "an unknown client type fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Telemetry.Connection("Bad", {
            ...clickhouse(name("connection-bad")),
            clientType: "not-a-client",
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);
