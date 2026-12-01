// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const network = yield* BetterStack.Cloud.Network("private", {
      ipPrefix: "10.0.0.0",
      ipPrefixLength: 24,
    });

    // #region migrations
    // Only the deploying machine may reach the public endpoint.
    const firewall = yield* BetterStack.Cloud.Firewall("db-access", {});
    yield* BetterStack.Cloud.FirewallRule("deployer", {
      firewallId: firewall.id,
      direction: "inbound",
      protocol: "tcp",
      portFrom: 5432,
      ipAddresses: ["203.0.113.7/32"],
    });

    const db = yield* BetterStack.Cloud.Postgres("db", {
      type: "PG1",
      database: "app",
      publicAccess: true,
      firewallIds: [firewall.id],
      networkIds: [network.id],
      migrations: "./migrations",
    });
    // #endregion migrations

    return { dbId: db.id, applied: db.migrationsHashes };
  }),
);
