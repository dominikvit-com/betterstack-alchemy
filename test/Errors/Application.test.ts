import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import * as Errors from "../../src/sdk/services/errors.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = {
  tags: ["provider:betterstack:errors", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
};
const run = test.provider.skipIf(!enabled.errors);

/** The live application, or `undefined` once it is gone. */
const getApp = (id: string) =>
  sdk(Errors.getApplication({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const appName = name("application");

      // Create
      const created = yield* stack.deploy(
        BetterStack.Errors.Application("App", { name: appName, platform: "bun_errors" }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(appName);
      expect(created.platform).toEqual("bun_errors");
      expect(Redacted.isRedacted(created.token)).toBe(true);
      expect(created.ingestingHost).toEqual(expect.any(String));
      // The DSN the Sentry SDK takes: https://<token>@<ingestingHost>/<id>
      expect(Redacted.value(created.dsn!)).toEqual(
        `https://${Redacted.value(created.token!)}@${created.ingestingHost}/${created.id}`,
      );
      const live = yield* getApp(created.id);
      expect(live?.name).toEqual(appName);
      // The SDK itself decodes the ingestion token as a secret.
      expect(Redacted.isRedacted(live?.token)).toBe(true);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(
        BetterStack.Errors.Application("App", { name: appName, platform: "bun_errors" }),
      );
      expect(writes()).toEqual(before);

      // Update in place
      const renamed = `${appName}-renamed`;
      const updated = yield* stack.deploy(
        BetterStack.Errors.Application("App", {
          name: renamed,
          platform: "bun_errors",
          ingestingPaused: true,
        }),
      );
      expect(updated.id).toEqual(created.id);
      const after = yield* getApp(created.id);
      expect(after?.name).toEqual(renamed);
      expect(after?.ingestingPaused).toEqual(true);

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Errors.Application);
      expect((yield* provider.list()).map((app) => app.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.name).toEqual(renamed);

      // Delete (force=true: the application may have received data)
      yield* stack.destroy();
      expect(yield* getApp(created.id)).toBeUndefined();
      if (mode === "offline") {
        const deletes = mock.requests({ operationId: "delete_application" });
        expect(deletes.at(-1)?.query).toMatchObject({ force: "true" });
      }
    }),
  options,
);

run(
  "the environment a Sentry SDK reads",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const env = yield* stack.deploy(
        Effect.gen(function* () {
          const errors = yield* BetterStack.Errors.Application("api-errors", {
            name: name("application-env"),
            platform: "bun_errors",
          });
          const env = {
            SENTRY_DSN: errors.dsn,
            SENTRY_ENVIRONMENT: "production",
          };
          return env;
        }),
      );
      expect(Redacted.value(env.SENTRY_DSN!)).toMatch(/^https:\/\/[^@]+@[^/]+\/\d+$/);
      expect(env.SENTRY_ENVIRONMENT).toEqual("production");
      yield* stack.destroy();
    }),
  options,
);

run(
  "changing the platform replaces the application",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const appName = name("application-replace");
      const first = yield* stack.deploy(
        BetterStack.Errors.Application("App", { name: appName, platform: "bun_errors" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Errors.Application("App", { name: appName, platform: "node_errors" }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.platform).toEqual("node_errors");
      expect(yield* getApp(first.id)).toBeUndefined();
      yield* stack.destroy();
      expect(yield* getApp(second.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "changing teamId replaces the application",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Errors.Application("Team", { platform: "bun_errors", teamId: "t1001" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Errors.Application("Team", { platform: "bun_errors", teamId: "t1002" }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.teamId).toEqual("t1002");
      const left = mock
        .all("errors", "application")
        .filter((record) => !record.deleted && record.attributes.team_id === "t1001");
      expect(left).toEqual([]);
      yield* stack.destroy();
    }),
  { tags: ["provider:betterstack:errors", "unit"], timeout: 60_000 },
);

run(
  "an application deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const appName = name("application-oob");
      const first = yield* stack.deploy(
        BetterStack.Errors.Application("App", { name: appName, platform: "bun_errors" }),
      );
      yield* sdk(Errors.deleteApplication({ id: first.id, force: true }));
      // A changed prop makes the engine reconcile (an unchanged one plans a no-op).
      const again = yield* stack.deploy(
        BetterStack.Errors.Application("App", {
          name: appName,
          platform: "bun_errors",
          ingestingPaused: true,
        }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getApp(again.id))?.ingestingPaused).toEqual(true);
      yield* stack.destroy();
      expect(yield* getApp(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.errors)(
  "an existing application with the same name is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const appName = name("application-adopt");
      const outside = yield* sdk(
        Errors.createApplication({ name: appName, platform: "bun_errors" }),
      );
      const adopted = yield* stack.deploy(
        BetterStack.Errors.Application("App", {
          name: appName,
          platform: "bun_errors",
          ingestingPaused: true,
        }),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getApp(outside.id))?.ingestingPaused).toEqual(true);
      yield* stack.destroy();
      expect(yield* getApp(outside.id)).toBeUndefined();
    }),
  options,
);

run(
  "an unknown platform fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Errors.Application("Bad", {
            name: name("application-bad"),
            platform: "cobol_errors",
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

run(
  "an application joins a group through applicationGroupId and leaves it with null",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const appName = name("application-grouped");
      const { group, app } = yield* stack.deploy(
        Effect.gen(function* () {
          const group = yield* BetterStack.Errors.ApplicationGroup("Group", {
            name: name("application-group-ref"),
          });
          const app = yield* BetterStack.Errors.Application("App", {
            name: appName,
            platform: "bun_errors",
            applicationGroupId: group.id,
          });
          return { group, app };
        }),
      );
      expect(app.applicationGroupId).toEqual(group.id);
      expect((yield* getApp(app.id))?.applicationGroupId).toEqual(group.id);

      const { app: alone } = yield* stack.deploy(
        Effect.gen(function* () {
          yield* BetterStack.Errors.ApplicationGroup("Group", {
            name: name("application-group-ref"),
          });
          const app = yield* BetterStack.Errors.Application("App", {
            name: appName,
            platform: "bun_errors",
          });
          return { app };
        }),
      );
      expect(alone.id).toEqual(app.id);
      expect((yield* getApp(app.id))?.applicationGroupId).toBeNull();
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "a partial jsTagConfiguration (merged by the API) is not sent again when another prop changes",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = {
        name: name("application-jstag"),
        platform: "bun_errors" as const,
        jsTagConfiguration: { sampling: { replays: 50 } },
      };
      const created = yield* stack.deploy(BetterStack.Errors.Application("App", props));
      const mark = mock.mark();
      yield* stack.deploy(
        BetterStack.Errors.Application("App", { ...props, name: name("application-jstag-2") }),
      );
      const patches = mock
        .requests({ since: mark })
        .filter((r) => r.method === "PATCH" && r.path.endsWith(`/${created.id}`));
      expect(patches).toHaveLength(1);
      expect(patches[0]!.body).toEqual({ name: name("application-jstag-2") });
      yield* stack.destroy();
    }),
  { tags: ["provider:betterstack:errors", "unit"], timeout: 60_000 },
);

test.provider.skipIf(mode !== "offline")(
  "a custom bucket's write-only secret is sent on create and compared as a subset: no perpetual update",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = {
        name: name("application-bucket"),
        platform: "bun_errors" as const,
        customBucket: {
          endpoint: "https://s3.example.com/errors",
          accessKeyId: Redacted.make("AKIAAPP"),
          secretAccessKey: Redacted.make("app-secret"),
          keepDataAfterRetention: true,
        },
      };
      yield* stack.deploy(BetterStack.Errors.Application("Bucket", props));
      const create = mock
        .requests({ operationId: "create_application" })
        .find((r) => (r.body as { name?: string }).name === props.name);
      expect((create?.body as any)?.custom_bucket?.secret_access_key).toEqual("app-secret");
      expect((create?.body as any)?.custom_bucket?.endpoint).toEqual(props.customBucket.endpoint);
      // The API never returns the secret: an unchanged deploy writes nothing.
      const before = writes();
      yield* stack.deploy(BetterStack.Errors.Application("Bucket", props));
      expect(writes()).toEqual(before);
      yield* stack.destroy();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.errors)(
  "adoption matches name AND platform: an application with the same name on another platform is not taken",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const appName = name("application-adopt-platform");
      const outside = yield* sdk(
        Errors.createApplication({ name: appName, platform: "bun_errors" }),
      );
      const created = yield* stack.deploy(
        BetterStack.Errors.Application("App", { name: appName, platform: "node_errors" }),
      );
      expect(created.id).not.toEqual(outside.id);
      expect((yield* getApp(outside.id))?.platform).toEqual("bun_errors");
      yield* stack.destroy();
      expect(yield* getApp(created.id)).toBeUndefined();
      yield* sdk(Errors.deleteApplication({ id: outside.id, force: true }));
    }),
  options,
);
