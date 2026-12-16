import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import { withoutOwner } from "../../src/internal/ownership.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, isolated, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 600_000 : 60_000,
};
const run = test.provider.skipIf(!enabled.cloud);

// Cloud creates need a team. Live runs take it from BETTERSTACK_TEAM_ID (the
// credentials); the offline mock's account is team `t1`.
const team = mode === "offline" ? { teamId: "t1" } : {};

// Public keys are not secrets; these were generated for the tests.
const KEY_1 =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKTuL0S2HntAcPP0bkwM17XWpQq5Wmj1zdOoArNW49KI alchemy-test-1";
const KEY_2 =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIG81tqI+zB0rr7Ev1uyJdlbOIMcC5MV2ClanuIYlS6V0 alchemy-test-2";

/** The live key, or `undefined` once it is gone. */
const getKey = (slug: string) =>
  sdk(Cloud.getSshKey({ slug })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Create a key outside the stack. `teamId` comes from the credentials, as for the resource. */
const createOutOfBand = (input: Omit<Cloud.CreateSshKeyRequest, "teamId">) =>
  sdk(Cloud.createSshKey({ ...team, ...input } as Cloud.CreateSshKeyRequest));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create, no-op, update, replace, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const slug = name("ssh-key");

      // Create
      const created = yield* stack.deploy(
        BetterStack.Cloud.SshKey("Key", {
          ...team,
          slug,
          publicKey: KEY_1,
          metadata: { role: "test" },
        }),
      );
      expect(created.slug).toEqual(slug);
      expect(created.publicKey).toEqual(KEY_1);
      expect(created.metadata).toEqual({ role: "test" });
      expect(created.availabilityZone).toEqual(expect.any(String));
      expect((yield* getKey(slug))?.publicKey).toEqual(KEY_1);

      // No-op redeploy: no write reaches the API
      const before = writes();
      const same = yield* stack.deploy(
        BetterStack.Cloud.SshKey("Key", {
          ...team,
          slug,
          publicKey: KEY_1,
          metadata: { role: "test" },
        }),
      );
      expect(same.slug).toEqual(slug);
      expect(writes()).toEqual(before);

      // Update in place (metadata)
      const updated = yield* stack.deploy(
        BetterStack.Cloud.SshKey("Key", {
          ...team,
          slug,
          publicKey: KEY_1,
          metadata: { role: "ops" },
        }),
      );
      expect(updated.metadata).toEqual({ role: "ops" });
      expect(withoutOwner((yield* getKey(slug))?.metadata)).toEqual({ role: "ops" });

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.SshKey);
      const listed = yield* provider.list();
      expect(listed.map((key) => key.slug)).toContain(slug);
      const found = yield* provider.lookup!({ slug });
      expect(found?.publicKey).toEqual(KEY_1);

      // Replace via a create-only field, keeping the explicit slug: delete first,
      // then create again once the slug is free.
      const replaced = yield* stack.deploy(
        BetterStack.Cloud.SshKey("Key", {
          ...team,
          slug,
          publicKey: KEY_2,
          metadata: { role: "ops" },
        }),
      );
      expect(replaced.slug).toEqual(slug);
      expect(replaced.publicKey).toEqual(KEY_2);
      expect((yield* getKey(slug))?.publicKey).toEqual(KEY_2);

      // Delete
      yield* stack.destroy();
      expect(yield* getKey(slug)).toBeUndefined();
    }),
  options,
);

run(
  "a generated slug is replaced create-before-delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Cloud.SshKey("Generated", { ...team, publicKey: KEY_1 }),
      );
      expect(first.slug).toEqual(expect.stringMatching(/^[A-Za-z0-9]/));
      const second = yield* stack.deploy(
        BetterStack.Cloud.SshKey("Generated", { ...team, publicKey: KEY_2 }),
      );
      expect(second.slug).not.toEqual(first.slug);
      expect(yield* getKey(first.slug)).toBeUndefined();
      expect((yield* getKey(second.slug))?.publicKey).toEqual(KEY_2);
      yield* stack.destroy();
      expect(yield* getKey(second.slug)).toBeUndefined();
    }),
  options,
);

run(
  "a key deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const slug = name("ssh-key-oob");
      yield* stack.deploy(
        BetterStack.Cloud.SshKey("Key", { ...team, slug, publicKey: KEY_1, metadata: { a: "1" } }),
      );
      yield* sdk(Cloud.deleteSshKey({ slug }));
      // The redeploy changes metadata so reconcile runs and observes the key missing.
      const again = yield* stack.deploy(
        BetterStack.Cloud.SshKey("Key", { ...team, slug, publicKey: KEY_1, metadata: { a: "2" } }),
      );
      expect(again.slug).toEqual(slug);
      expect(withoutOwner((yield* getKey(slug))?.metadata)).toEqual({ a: "2" });
      yield* stack.destroy();
      expect(yield* getKey(slug)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloud)(
  "an existing key with the same slug is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const slug = name("ssh-key-adopt");
      yield* createOutOfBand({ slug, publicKey: KEY_1, metadata: { from: "outside" } });
      const adopted = yield* stack.deploy(
        BetterStack.Cloud.SshKey("Key", {
          ...team,
          slug,
          publicKey: KEY_1,
          metadata: { from: "stack" },
        }),
      );
      expect(adopted.slug).toEqual(slug);
      expect(withoutOwner((yield* getKey(slug))?.metadata)).toEqual({ from: "stack" });
      yield* stack.destroy();
      expect(yield* getKey(slug)).toBeUndefined();
    }),
  options,
);

run(
  "an invalid public key fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The spec can't express "an OpenSSH key", so offline the mock is told to refuse it.
      if (mode === "offline") mock.failNext({ operationId: "create_ssh_key" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Cloud.SshKey("Bad", { ...team, publicKey: "not a public key" })),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "serverIds attach and detach through their action endpoints",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const a = mock.seed("cloud", "server", { name: "a", status: "running" }).id;
      const b = mock.seed("cloud", "server", { name: "b", status: "running" }).id;
      const slug = name("ssh-key-attach");
      const created = yield* stack.deploy(
        BetterStack.Cloud.SshKey("Key", { ...team, slug, publicKey: KEY_1, serverIds: [a] }),
      );
      expect(created.serverIds).toEqual([a]);
      const attachCalls = () => mock.requests().filter((r) => r.path.endsWith(`/${slug}/attach`));
      const detachCalls = () => mock.requests().filter((r) => r.path.endsWith(`/${slug}/detach`));
      // On create the ids go in the create body; no attach call.
      expect(attachCalls().length).toEqual(0);

      const swapped = yield* stack.deploy(
        BetterStack.Cloud.SshKey("Key", { ...team, slug, publicKey: KEY_1, serverIds: [b] }),
      );
      expect(swapped.serverIds).toEqual([b]);
      expect(attachCalls().length).toEqual(1);
      expect(detachCalls().length).toEqual(1);
      yield* stack.destroy();
    }),
  { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 },
);

run(
  "ownership: the marker is on the key, hidden from attributes, and list returns only marked keys",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const ours = name("ssh-key-owned");
      const foreign = name("ssh-key-foreign");
      const key = yield* stack.deploy(
        BetterStack.Cloud.SshKey("Owned", {
          ...team,
          slug: ours,
          publicKey: KEY_1,
          metadata: { role: "x" },
        }),
      );
      // A key nobody's stack created.
      yield* createOutOfBand({ slug: foreign, publicKey: KEY_2 });
      const live = yield* getKey(ours);
      const marker = (live?.metadata as Record<string, unknown> | undefined)?.alchemy;
      expect(String(marker)).toContain("/Owned#");
      expect(key.metadata).toEqual({ role: "x" });
      const provider = yield* Provider.findProvider(BetterStack.Cloud.SshKey);
      const listed = (yield* provider.list()).map((k) => k.slug);
      expect(listed).toContain(ours);
      expect(listed).not.toContain(foreign);
      yield* sdk(Cloud.deleteSshKey({ slug: foreign }));
      yield* stack.destroy();
      expect(yield* getKey(ours)).toBeUndefined();
    }),
  options,
);

// Its own mock account (it turns `listDestroyed` on), with a short delete-retry budget.
const held = mode === "offline" ? isolated("held") : undefined;
const heldTest =
  held === undefined
    ? undefined
    : Test.make({
        providers: held.providers().pipe(
          Layer.provide(
            Layer.succeed(WaitBudgets, {
              "*": { timeout: "10 seconds", interval: "5 millis" },
              "BetterStack.Cloud.SshKey:retryDelete": {
                timeout: "150 millis",
                interval: "20 millis",
              },
            }),
          ),
        ),
      }).test;

heldTest?.provider.skipIf(mode !== "offline")(
  "delete detaches the key from every server first; a server destroyed outside the stack doesn't hold it, a stopped one does (typed SshKeyHeld)",
  (stack) =>
    Effect.gen(function* () {
      const h = held!;
      h.mock.configure({ listDestroyed: true });
      yield* stack.destroy();
      // A server created WITH the key (not through `serverIds`): the stack never attached it.
      const slug = name("ssh-key-held");
      const key = yield* stack.deploy(
        BetterStack.Cloud.SshKey("Key", { ...team, slug, publicKey: KEY_1 }),
      );
      const web = String(
        (yield* h.sdk(
          Cloud.createServer({
            ...team,
            name: name("ssh-held-web"),
            serverType: "AM1",
            image: "ubuntu-26-04",
            sshKeys: [key.slug],
          }),
        )).id,
      );
      const until = (id: string, status: string) =>
        Effect.gen(function* () {
          let seen: string | undefined;
          for (let i = 0; i < 50 && seen !== status; i++) {
            seen = (yield* h.sdk(Cloud.getServer({ id }))).status;
          }
          expect(seen).toEqual(status);
        });
      yield* until(web, "running");
      // Delete: detached from every server (`all: true`), then deleted.
      const mark = h.mock.mark();
      yield* stack.destroy();
      const detach = h.mock
        .requests({ since: mark } as never)
        .find((r) => r.operationId === "detach_ssh_key");
      expect(detach?.body).toEqual({ all: true });
      expect((yield* h.sdk(Cloud.getServer({ id: web }))).sshKeys).toEqual([]);
      expect(
        yield* h
          .sdk(Cloud.getSshKey({ slug }))
          .pipe(Effect.catchTag("NotFound", () => Effect.undefined)),
      ).toBeUndefined();

      // A server destroyed OUTSIDE the stack still lists the key, and no longer holds it.
      const slug2 = name("ssh-key-held-2");
      yield* stack.deploy(
        BetterStack.Cloud.SshKey("Key", { ...team, slug: slug2, publicKey: KEY_2 }),
      );
      const gone = String(
        (yield* h.sdk(
          Cloud.createServer({
            ...team,
            name: name("ssh-held-gone"),
            serverType: "AM1",
            image: "ubuntu-26-04",
            sshKeys: [slug2],
          }),
        )).id,
      );
      yield* h.sdk(Cloud.deleteServer({ id: gone }));
      h.mock.settle();
      // The delete has finished; the server still lists the key.
      yield* until(gone, "destroyed");
      expect((yield* h.sdk(Cloud.getServer({ id: gone }))).sshKeys).toEqual([slug2]);
      yield* stack.destroy();
      const keyOf = (s: string) =>
        h
          .sdk(Cloud.getSshKey({ slug: s }))
          .pipe(Effect.catchTag("NotFound", () => Effect.undefined));
      expect(yield* keyOf(slug2)).toBeUndefined();

      // A STOPPED server is skipped by the detach, so it keeps the key: typed, naming it.
      const slug3 = name("ssh-key-held-3");
      yield* stack.deploy(
        BetterStack.Cloud.SshKey("Key", { ...team, slug: slug3, publicKey: KEY_1 }),
      );
      const stopped = String(
        (yield* h.sdk(
          Cloud.createServer({
            ...team,
            name: name("ssh-held-stopped"),
            serverType: "AM1",
            image: "ubuntu-26-04",
            sshKeys: [slug3],
          }),
        )).id,
      );
      yield* until(stopped, "running");
      yield* h.sdk(Cloud.stopServer({ id: stopped }));
      yield* until(stopped, "stopped");
      const error = yield* Effect.flip(stack.destroy());
      const text = JSON.stringify(error) + String((error as { message?: string }).message ?? "");
      expect(text).toContain("SshKeyHeld");
      expect(text).toContain(`server ${stopped}`);
      expect(text).not.toContain(`server ${gone}`);
      // The state row stays (the key exists); once the server is gone, destroy succeeds.
      expect((yield* keyOf(slug3))?.slug).toEqual(slug3);
      yield* h.sdk(Cloud.deleteServer({ id: stopped }));
      yield* until(stopped, "destroyed");
      yield* stack.destroy();
      expect(yield* keyOf(slug3)).toBeUndefined();
      h.mock.remove("cloud", "server", web);
    }),
  { ...options, timeout: 60_000 },
);
