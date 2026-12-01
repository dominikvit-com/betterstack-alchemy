// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region launch
    const server = yield* BetterStack.Cloud.Server("box", {
      serverType: "AM1",
      image: "ubuntu-26-04",
    });
    // #endregion launch

    // #region find
    const type = yield* BetterStack.Cloud.findServerType({ minVcpu: 2, family: "AM" }).pipe(
      Effect.orDie,
    );
    const ubuntu = yield* BetterStack.Cloud.findImage({ distribution: "ubuntu", lts: true }).pipe(
      Effect.orDie,
    );
    const sized = yield* BetterStack.Cloud.Server("sized", {
      serverType: type.name!,
      image: ubuntu.slug!,
    });
    // #endregion find

    // #region ssh-key
    const key = yield* BetterStack.Cloud.SshKey("laptop", {
      publicKey:
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEF0uIiLF54lpavoiG7O95cChLJ80vbi0Nh08Kf3+G/a me@example.com",
    });
    const withKey = yield* BetterStack.Cloud.Server("api", {
      serverType: "AM1",
      image: "ubuntu-26-04",
      sshKeys: [key.slug],
    });
    // #endregion ssh-key

    // #region user-data
    const web = yield* BetterStack.Cloud.Server("web", {
      serverType: "AM1",
      image: "ubuntu-26-04",
      userData: `#cloud-config
packages:
  - nginx`,
    });
    // #endregion user-data

    // #region plain
    const plain = yield* BetterStack.Cloud.Server("plain", {
      serverType: "AM1",
      image: "ubuntu-26-04",
      sshKeys: [key.slug],
      bootstrap: false,
    });
    // #endregion plain

    // #region attach
    const network = yield* BetterStack.Cloud.Network("private", {
      ipPrefix: "10.0.0.0",
      ipPrefixLength: 24,
    });
    const firewall = yield* BetterStack.Cloud.Firewall("public", {});
    const attached = yield* BetterStack.Cloud.Server("attached", {
      serverType: "AM1",
      image: "ubuntu-26-04",
      networkIds: [network.id],
      firewallIds: [firewall.id],
    });
    // #endregion attach

    // #region placement
    const spread = yield* BetterStack.Cloud.PlacementGroup("replicas", {
      placementType: "spread",
    });
    const a = yield* BetterStack.Cloud.Server("a", {
      serverType: "AM1",
      image: "ubuntu-26-04",
      placementGroupId: spread.id,
    });
    const b = yield* BetterStack.Cloud.Server("b", {
      serverType: "AM1",
      image: "ubuntu-26-04",
      placementGroupId: spread.id,
    });
    // #endregion placement

    // #region snapshots
    yield* BetterStack.Cloud.ScheduledSnapshot("nightly", {
      serverId: server.id,
      frequency: "daily",
    });
    // #endregion snapshots

    // #region snapshot
    yield* BetterStack.Cloud.Snapshot("before-upgrade", { serverId: server.id });
    // #endregion snapshot

    // #region pool
    yield* BetterStack.Cloud.ServerPool("workers", {
      image: "ubuntu-26-04",
      serverType: "AM1",
      minSize: 1,
      maxSize: 2,
      defaults: { sshKeys: [key.slug] },
    });
    // #endregion pool

    // #region lookup
    const existing = BetterStack.Cloud.Server.lookup({ name: "web-1" });
    // #endregion lookup

    return {
      ssh: server.sshHost,
      sized: sized.id,
      withKey: withKey.id,
      web: web.id,
      plain: plain.id,
      attached: attached.id,
      a: a.id,
      b: b.id,
      existing: existing.id,
    };
  }),
);
