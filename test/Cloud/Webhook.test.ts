import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: 120_000,
};
const run = test.provider.skipIf(!enabled.cloud);

// Cloud creates need a team. Live runs take it from the token; the offline mock's account is team `t1`.
const team = mode === "offline" ? { teamId: "t1" } : {};

// Nothing of ours receives deliveries: example.com only, and every webhook is created paused.
const URL_1 = "https://example.com/alchemy-test/hook-1";
const URL_2 = "https://example.com/alchemy-test/hook-2";

/** The live webhook, or `undefined` once it is gone. */
const getWebhook = (id: string) =>
  sdk(Cloud.getWebhook({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const hookName = name("webhook");
      const props = {
        ...team,
        name: hookName,
        url: URL_1,
        webhookTypes: ["server", "volume"],
        status: "paused" as const,
      };

      // Create
      const created = yield* stack.deploy(BetterStack.Cloud.Webhook("Hook", props));
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(hookName);
      expect(created.url).toEqual(URL_1);
      expect(created.status).toEqual("paused");
      expect(Redacted.isRedacted(created.secret)).toEqual(true);
      expect(Redacted.value(created.secret!).length).toBeGreaterThan(0);
      const live = yield* getWebhook(created.id);
      expect(live?.webhookTypes).toEqual(["server", "volume"]);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(BetterStack.Cloud.Webhook("Hook", props));
      expect(writes()).toEqual(before);

      // Update in place: url, types and name
      const updated = yield* stack.deploy(
        BetterStack.Cloud.Webhook("Hook", {
          ...props,
          name: `${hookName}-renamed`,
          url: URL_2,
          webhookTypes: ["firewall"],
        }),
      );
      expect(updated.id).toEqual(created.id);
      const after = yield* getWebhook(created.id);
      expect(after?.url).toEqual(URL_2);
      expect(after?.webhookTypes).toEqual(["firewall"]);
      expect(after?.name).toEqual(`${hookName}-renamed`);
      // The signing secret survives an update.
      expect(Redacted.value(updated.secret!)).toEqual(Redacted.value(created.secret!));

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.Webhook);
      expect((yield* provider.list()).map((hook) => hook.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.url).toEqual(URL_2);
      expect((yield* provider.lookup!({ name: `${hookName}-renamed` }))?.id).toEqual(created.id);

      // Delete
      yield* stack.destroy();
      expect(yield* getWebhook(created.id)).toBeUndefined();
    }),
  options,
);

run(
  "a webhook deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = {
        ...team,
        name: name("webhook-oob"),
        url: URL_1,
        webhookTypes: ["network"],
        status: "paused" as const,
      };
      const first = yield* stack.deploy(BetterStack.Cloud.Webhook("Oob", props));
      yield* sdk(Cloud.deleteWebhook({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Cloud.Webhook("Oob", { ...props, webhookTypes: ["network", "firewall"] }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getWebhook(again.id))?.webhookTypes).toEqual(["network", "firewall"]);
      yield* stack.destroy();
      expect(yield* getWebhook(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloud)(
  "an existing webhook with the same name and url is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const hookName = name("webhook-adopt");
      const outside = yield* sdk(
        Cloud.createWebhook({
          ...team,
          name: hookName,
          url: URL_1,
          webhookTypes: ["server"],
          status: "paused",
        } as Cloud.CreateWebhookRequest),
      );
      const id = String(outside.id);
      const adopted = yield* stack.deploy(
        BetterStack.Cloud.Webhook("Adopt", {
          ...team,
          name: hookName,
          url: URL_1,
          webhookTypes: ["server", "ssh_key"],
          status: "paused",
        }),
      );
      expect(adopted.id).toEqual(id);
      expect((yield* getWebhook(id))?.webhookTypes).toEqual(["server", "ssh_key"]);
      yield* stack.destroy();
      expect(yield* getWebhook(id)).toBeUndefined();
    }),
  options,
);

run(
  "an unknown status fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.Webhook("Bad", {
            ...team,
            url: URL_1,
            webhookTypes: ["server"],
            status: "sleeping",
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "replace via teamId, and a webhook the API paused is resumed by the next change",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const base = { url: URL_1, webhookTypes: ["server"], status: "active" as const };
      const first = yield* stack.deploy(
        BetterStack.Cloud.Webhook("Team", { teamId: "t1", ...base }),
      );
      // After 10 failed deliveries the API pauses a webhook by itself.
      mock.update("cloud", "webhook", first.id, { status: "paused", failed_deliveries: 10 });
      const resumed = yield* stack.deploy(
        BetterStack.Cloud.Webhook("Team", { teamId: "t1", ...base, url: URL_2 }),
      );
      expect(resumed.id).toEqual(first.id);
      expect((yield* getWebhook(first.id))?.status).toEqual("active");

      const second = yield* stack.deploy(
        BetterStack.Cloud.Webhook("Team", { teamId: "t2", ...base, url: URL_2 }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(mock.get("cloud", "webhook", second.id)?.attributes.team_id).toEqual("t2");
      expect(yield* getWebhook(first.id)).toBeUndefined();
      yield* stack.destroy();
      expect(yield* getWebhook(second.id)).toBeUndefined();
    }),
  { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 },
);

test.provider.skipIf(mode !== "offline")(
  "the documented examples plan as creates",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const plan = yield* stack.plan(
        Effect.gen(function* () {
          const hook = yield* BetterStack.Cloud.Webhook("events", {
            url: "https://example.com/hooks/betterstack",
            webhookTypes: ["server", "volume"],
          });
          yield* BetterStack.Cloud.Webhook("audit", {
            name: "audit",
            url: "https://example.com/hooks/audit",
            webhookTypes: ["firewall", "ssh_key", "reserved_ip"],
            status: "paused",
          });
          const signingSecret = hook.secret; // Redacted<string>
          return signingSecret;
        }),
      );
      expect(Object.keys(plan.resources).sort()).toEqual(["audit", "events"]);
      expect(new Set(Object.values(plan.resources).map((r) => r.action))).toEqual(
        new Set(["create"]),
      );
      // The JSDoc lookup example, type-checked only: a lookup resolves during a deploy
      // (see the list and lookup cases above), and this id doesn't exist.
      void BetterStack.Cloud.Webhook.lookup({ name: "audit" });
    }),
  { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 },
);
