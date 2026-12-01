// file: src/server.ts
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export const Laptop = BetterStack.Cloud.SshKey("Laptop", {
  publicKey:
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEF0uIiLF54lpavoiG7O95cChLJ80vbi0Nh08Kf3+G/a you@laptop",
});

export const Wall = BetterStack.Cloud.Firewall("Wall", {
  rules: [
    { direction: "inbound", protocol: "tcp", portFrom: 22, ipAddresses: ["0.0.0.0/0", "::/0"] },
    { direction: "inbound", protocol: "tcp", portFrom: 3000, ipAddresses: ["0.0.0.0/0", "::/0"] },
    { direction: "outbound", protocol: "any", portFrom: 0, ipAddresses: ["0.0.0.0/0", "::/0"] },
  ],
});

export const Box = BetterStack.Cloud.Server(
  "Box",
  Effect.gen(function* () {
    const key = yield* Laptop;
    const wall = yield* Wall;
    return {
      serverType: "AM1",
      image: "ubuntu-26-04",
      sshKeys: [key.slug],
      firewallIds: [wall.id],
    };
  }),
);

export const Data = BetterStack.Cloud.Volume(
  "Data",
  Effect.gen(function* () {
    const server = yield* Box;
    return { serverId: server.id, sizeGb: 10, format: "ext4" as const };
  }),
);
