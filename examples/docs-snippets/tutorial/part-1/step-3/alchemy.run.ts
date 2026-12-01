// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const key = yield* BetterStack.Cloud.SshKey("Laptop", {
      publicKey:
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEF0uIiLF54lpavoiG7O95cChLJ80vbi0Nh08Kf3+G/a you@laptop",
    });

    const server = yield* BetterStack.Cloud.Server("Box", {
      serverType: "AM1",
      image: "ubuntu-26-04",
      sshKeys: [key.slug],
    });
    void server; // docs:hide
  }),
);
