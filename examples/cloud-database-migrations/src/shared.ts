/**
 * The resources the stack and the Service share: a private network, the
 * database (with its migrations) on it, and one server on it.
 */
import * as Effect from "effect/Effect";
import * as BetterStack from "../../../src/index.ts";

export const API_PORT = 3000;

/** The address migrations run from: the machine (or CI runner) that deploys. */
const DEPLOYER_CIDR = process.env.DEPLOYER_CIDR ?? "203.0.113.7/32";

/** The private network the server reaches the database on. */
export const Net = BetterStack.Cloud.Network("Net", { ipPrefix: "10.0.0.0", ipPrefixLength: 24 });

/** The database's firewall: Postgres from the deploying machine only (for migrations). */
export const DbAccess = BetterStack.Cloud.Firewall("DbAccess", {});

export const DbAccessRules = Effect.gen(function* () {
  const firewall = yield* DbAccess;
  return yield* BetterStack.Cloud.FirewallRule("Deployer", {
    firewallId: firewall.id,
    direction: "inbound",
    protocol: "tcp",
    portFrom: 5432,
    ipAddresses: [DEPLOYER_CIDR],
  });
});

/**
 * The database. `migrations` applies `./migrations` on every deploy, over the
 * public endpoint (hence `publicAccess` and the firewall); the Service uses
 * the private `connectionUri`.
 */
export const Db = BetterStack.Cloud.Postgres(
  "Db",
  Effect.gen(function* () {
    const network = yield* Net;
    const firewall = yield* DbAccess;
    return {
      type: "PG1",
      networkIds: [network.id],
      publicAccess: true,
      firewallIds: [firewall.id],
      migrations: new URL("../migrations", import.meta.url).pathname,
    };
  }),
);

/** The server's own firewall: SSH (the deploy needs it) and the API. */
export const Wall = BetterStack.Cloud.Firewall("Wall", {});

export const WallRules = Effect.gen(function* () {
  const firewall = yield* Wall;
  const open = (id: string, port: number) =>
    BetterStack.Cloud.FirewallRule(id, {
      firewallId: firewall.id,
      direction: "inbound",
      protocol: "tcp",
      portFrom: port,
      ipAddresses: ["0.0.0.0/0", "::/0"],
    });
  return [yield* open("Ssh", 22), yield* open("Api", API_PORT)];
});

export const Box = BetterStack.Cloud.Server(
  "Box",
  Effect.gen(function* () {
    const firewall = yield* Wall;
    return { serverType: "AM1", image: "ubuntu-26-04", firewallIds: [firewall.id] };
  }),
);

/** The server's address on the private network. */
export const BoxOnNet = Effect.gen(function* () {
  const server = yield* Box;
  const network = yield* Net;
  return yield* BetterStack.Cloud.ServerPrivateIp("BoxOnNet", {
    serverId: server.id,
    networkId: network.id,
  });
});
