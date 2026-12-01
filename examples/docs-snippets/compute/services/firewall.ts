// file: src/firewall.ts
import * as BetterStack from "betterstack-alchemy";

export const Wall = BetterStack.Cloud.Firewall("Wall", {
  rules: [
    // The deploy reaches the server over SSH.
    { direction: "inbound", protocol: "tcp", portFrom: 22, ipAddresses: ["0.0.0.0/0", "::/0"] },
    // The Service's port.
    { direction: "inbound", protocol: "tcp", portFrom: 3000, ipAddresses: ["0.0.0.0/0", "::/0"] },
    { direction: "outbound", protocol: "any", portFrom: 0, ipAddresses: ["0.0.0.0/0", "::/0"] },
  ],
});
