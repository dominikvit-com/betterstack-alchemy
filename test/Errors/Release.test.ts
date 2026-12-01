import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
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

/** The live release, or `undefined` once it is gone. */
const getRelease = (id: string) =>
  sdk(Errors.getRelease({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** An application and a release of it, in one stack. */
const appWithRelease = (
  suffix: string,
  release: { version: string; environment?: string[]; teamId?: string },
) =>
  Effect.gen(function* () {
    const errors = yield* BetterStack.Errors.Application("api-errors", {
      name: name(`release-app-${suffix}`),
      platform: "bun_errors",
    });
    const registered = yield* BetterStack.Errors.Release("v1", {
      applicationId: errors.id,
      ...release,
    });
    return { app: errors, release: registered };
  });

run(
  "register, no-op, replace on version, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create
      const { app, release } = yield* stack.deploy(
        appWithRelease("main", { version: "v1.2.3", environment: ["production"] }),
      );
      expect(release.id).toEqual(expect.any(String));
      expect(release.applicationId).toEqual(app.id);
      expect(release.version).toEqual("v1.2.3");
      expect(release.environment).toEqual(["production"]);
      const live = yield* getRelease(release.id);
      expect(live?.version).toEqual("v1.2.3");
      expect(String(live?.applicationId)).toEqual(app.id);
      if (mode === "offline") {
        const sent = mock.requests({ operationId: "create_release" }).at(-1)?.body;
        expect(sent).toEqual({
          version: "v1.2.3",
          applications: [Number(app.id)],
          environment: ["production"],
        });
      }

      // No-op redeploy
      const before = writes();
      yield* stack.deploy(
        appWithRelease("main", { version: "v1.2.3", environment: ["production"] }),
      );
      expect(writes()).toEqual(before);

      // A new version replaces the release (the API has no update)
      const { release: next } = yield* stack.deploy(
        appWithRelease("main", { version: "v1.2.4", environment: ["production"] }),
      );
      expect(next.id).not.toEqual(release.id);
      expect(next.version).toEqual("v1.2.4");
      expect(yield* getRelease(release.id)).toBeUndefined();

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Errors.Release);
      expect((yield* provider.list()).map((r) => r.id)).toContain(next.id);
      expect((yield* provider.lookup!({ id: next.id }))?.version).toEqual("v1.2.4");

      // Delete
      yield* stack.destroy();
      expect(yield* getRelease(next.id)).toBeUndefined();
    }),
  options,
);

run(
  "an environment change deletes the old release first and registers it again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { release } = yield* stack.deploy(
        appWithRelease("env", { version: "v2.0.0", environment: ["staging"] }),
      );
      const { release: again } = yield* stack.deploy(
        appWithRelease("env", { version: "v2.0.0", environment: ["production"] }),
      );
      // Still registered, with the new environment recorded.
      expect(again.version).toEqual("v2.0.0");
      expect(again.environment).toEqual(["production"]);
      expect((yield* getRelease(again.id))?.version).toEqual("v2.0.0");
      if (mode === "offline") {
        // Tests in this file share the mock account: only this release's requests.
        const ops = mock
          .requests()
          .filter(
            (r) =>
              (r.operationId === "create_release" &&
                (r.body as { version?: string }).version === "v2.0.0") ||
              (r.operationId === "delete_release" && r.path.endsWith(`/${release.id}`)),
          )
          .map((r) => r.operationId);
        // The old release is deleted before it is registered again.
        expect(ops).toEqual(["create_release", "delete_release", "create_release"]);
        expect(again.id).not.toEqual(release.id);
      }
      yield* stack.destroy();
      expect(yield* getRelease(again.id)).toBeUndefined();
    }),
  options,
);

run(
  "a release deleted out of band is registered again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { release } = yield* stack.deploy(appWithRelease("oob", { version: "v3.0.0" }));
      yield* sdk(Errors.deleteRelease({ id: release.id }));
      // An environment change makes the engine reconcile.
      const { release: again } = yield* stack.deploy(
        appWithRelease("oob", { version: "v3.0.0", environment: ["production"] }),
      );
      expect((yield* getRelease(again.id))?.version).toEqual("v3.0.0");
      expect(yield* getRelease(release.id)).toBeUndefined();
      yield* stack.destroy();
      expect(yield* getRelease(again.id)).toBeUndefined();
    }),
  options,
);

run(
  "replacing the application in the same deploy replaces the release onto the new one",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const program = (platform: string) =>
        Effect.gen(function* () {
          const app = yield* BetterStack.Errors.Application("api-errors", {
            name: name("release-app-moved"),
            platform,
          });
          const release = yield* BetterStack.Errors.Release("v1", {
            applicationId: app.id,
            version: "v5.0.0",
          });
          return { app, release };
        });
      const first = yield* stack.deploy(program("bun_errors"));
      // `platform` is create-only: the application is replaced, so its id is unknown at plan
      // time; the release must follow it rather than stay on the deleted application.
      const second = yield* stack.deploy(program("node_errors"));
      expect(second.app.id).not.toEqual(first.app.id);
      expect(second.release.applicationId).toEqual(second.app.id);
      expect(second.release.id).not.toEqual(first.release.id);
      const live = yield* getRelease(second.release.id);
      expect(String(live?.applicationId)).toEqual(second.app.id);
      yield* stack.destroy();
      expect(yield* getRelease(second.release.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.errors)(
  "a version the application already has is adopted",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { app } = yield* stack.deploy(
        Effect.gen(function* () {
          const app = yield* BetterStack.Errors.Application("api-errors", {
            name: name("release-app-adopt"),
            platform: "bun_errors",
          });
          return { app };
        }),
      );
      const outsideId = String(
        (yield* sdk(Errors.createRelease({ version: "v4.0.0", applications: [Number(app.id)] })))
          .releases?.[0]?.id,
      );
      const { release } = yield* stack.deploy(appWithRelease("adopt", { version: "v4.0.0" }));
      expect(release.id).toEqual(outsideId);
      yield* stack.destroy();
      expect(yield* getRelease(outsideId)).toBeUndefined();
    }),
  options,
);

run(
  "a release on an unknown application fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The API refuses an unknown application with 422 (seen 2026-12-01), and so does the mock.
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Errors.Release("Bad", { applicationId: "1", version: "v0" })),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);
