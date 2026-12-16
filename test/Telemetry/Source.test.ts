import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Drift from "alchemy/Drift";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import { fromSource } from "../../src/sdk/credentials.ts";
import * as Ingest from "../../src/sdk/services/ingest.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { enabled, isolated, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

// Sources count against the plan's quota: live, run the tests that hold one one at a time.
const options = {
  tags: ["provider:betterstack:telemetry", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
  exclusive: mode === "live" ? "betterstack-telemetry-source" : false,
};
const offlineOptions = { tags: ["provider:betterstack:telemetry", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(!enabled.telemetry);
const offline = test.provider.skipIf(mode !== "offline");

/** The live source, or `undefined` once it is gone. */
const getSource = (id: string) =>
  sdk(Telemetry.getSource({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/**
 * The mock answers `ingesting_host: null` (it has no data plane): give a
 * mock source the host the real API assigns. Live, the API already did.
 */
const MOCK_HOST = "s1234.eu-nbg-2.betterstackdata.com";
const assignHost = (id: string) => {
  if (mode === "offline") mock.update("telemetry", "source", id, { ingesting_host: MOCK_HOST });
};

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const sourceName = name("source");

      // Create: the ingest token and host come back
      const created = yield* stack.deploy(
        BetterStack.Telemetry.Source("Logs", { name: sourceName, platform: "http" }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(sourceName);
      expect(created.platform).toEqual("http");
      expect(Redacted.isRedacted(created.token)).toEqual(true);
      expect(Redacted.value(created.token as Redacted.Redacted<string>).length).toBeGreaterThan(0);
      if (mode === "live") expect(created.ingestingHost).toEqual(expect.any(String));
      expect(created.ingestUrl).toEqual(
        created.ingestingHost ? `https://${created.ingestingHost}` : null,
      );
      expect((yield* getSource(created.id))?.name).toEqual(sourceName);
      assignHost(created.id);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(
        BetterStack.Telemetry.Source("Logs", { name: sourceName, platform: "http" }),
      );
      expect(writes()).toEqual(before);

      // Update in place
      const renamed = `${sourceName}-renamed`;
      const updated = yield* stack.deploy(
        BetterStack.Telemetry.Source("Logs", {
          name: renamed,
          platform: "http",
          ingestingPaused: true,
        }),
      );
      expect(updated.id).toEqual(created.id);
      expect(updated.ingestingHost).toEqual(expect.any(String));
      expect(updated.ingestUrl).toEqual(`https://${updated.ingestingHost}`);
      const live = yield* getSource(created.id);
      expect(live?.name).toEqual(renamed);
      expect(live?.ingestingPaused).toEqual(true);

      // list (tolerates sources this test did not create) and lookup
      const provider = yield* Provider.findProvider(BetterStack.Telemetry.Source);
      expect((yield* provider.list()).map((source) => source.id)).toContain(created.id);
      const found = yield* provider.lookup!({ id: created.id });
      expect(found?.name).toEqual(renamed);
      expect(found?.ingestUrl).toEqual(updated.ingestUrl);

      // Delete: force=true, so a source with data goes too
      yield* stack.destroy();
      expect(yield* getSource(created.id)).toBeUndefined();
      if (mode === "offline") {
        const deletes = mock.requests().filter((r) => r.method === "DELETE");
        expect(deletes.at(-1)?.query.force).toEqual("true");
      }
    }),
  options,
);

run(
  "changing platform replaces the source",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const sourceName = name("source-replace");
      const first = yield* stack.deploy(
        BetterStack.Telemetry.Source("Replaced", { name: sourceName, platform: "http" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Telemetry.Source("Replaced", { name: sourceName, platform: "vector" }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.platform).toEqual("vector");
      expect(yield* getSource(first.id)).toBeUndefined();
      yield* stack.destroy();
      expect(yield* getSource(second.id)).toBeUndefined();
    }),
  options,
);

run(
  "a source deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const sourceName = name("source-oob");
      const first = yield* stack.deploy(
        BetterStack.Telemetry.Source("Oob", { name: sourceName, platform: "http" }),
      );
      yield* sdk(Telemetry.deleteSource({ id: first.id, force: true }));
      // A changed prop makes the engine reconcile, which observes the source is gone.
      const again = yield* stack.deploy(
        BetterStack.Telemetry.Source("Oob", {
          name: sourceName,
          platform: "http",
          ingestingPaused: true,
        }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getSource(again.id))?.ingestingPaused).toEqual(true);
      yield* stack.destroy();
      expect(yield* getSource(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.telemetry)(
  "an existing source with the same name and platform is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const sourceName = name("source-adopt");
      const outside = yield* sdk(Telemetry.createSource({ name: sourceName, platform: "http" }));
      const adopted = yield* stack.deploy(
        BetterStack.Telemetry.Source("Adopted", {
          name: sourceName,
          platform: "http",
          ingestingPaused: true,
        }),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getSource(outside.id))?.ingestingPaused).toEqual(true);
      yield* stack.destroy();
      expect(yield* getSource(outside.id)).toBeUndefined();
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
          BetterStack.Telemetry.Source("Bad", {
            name: name("source-bad"),
            platform: "not-a-platform",
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

run(
  "a source joins a group through sourceGroupId and leaves it with null; its token and URL wire into an app",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const sourceName = name("source-grouped");
      const { group, source } = yield* stack.deploy(
        Effect.gen(function* () {
          const group = yield* BetterStack.Telemetry.SourceGroup("Backend", {
            name: name("source-group-for-source"),
          });
          const source = yield* BetterStack.Telemetry.Source("Grouped", {
            name: sourceName,
            platform: "vector",
            sourceGroupId: group.id,
          });
          return { group, source };
        }),
      );
      expect(source.sourceGroupId).toEqual(group.id);
      expect((yield* getSource(source.id))?.sourceGroupId).toEqual(group.id);
      assignHost(source.id);

      // Dropping the reference clears it on the source; the JSDoc examples
      // hand its token and URL to an application.
      const { alone, env, sink } = yield* stack.deploy(
        Effect.gen(function* () {
          yield* BetterStack.Telemetry.SourceGroup("Backend", {
            name: name("source-group-for-source"),
          });
          const vector = yield* BetterStack.Telemetry.Source("Grouped", {
            name: sourceName,
            platform: "vector",
          });
          const env = {
            OTEL_EXPORTER_OTLP_ENDPOINT: vector.ingestUrl,
            BETTERSTACK_SOURCE_TOKEN: vector.token,
          };
          const sink = Output.interpolate`[sinks.better_stack]
type = "http"
inputs = ["app_logs"]
uri = "${vector.ingestUrl}"
encoding.codec = "json"
auth.strategy = "bearer"
auth.token = "\${BETTERSTACK_SOURCE_TOKEN}"
`;
          return { alone: vector, env, sink };
        }),
      );
      expect(alone.ingestingHost).toEqual(expect.any(String));
      expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toEqual(`https://${alone.ingestingHost}`);
      expect(Redacted.isRedacted(env.BETTERSTACK_SOURCE_TOKEN)).toEqual(true);
      expect(sink).toContain(`uri = "https://${alone.ingestingHost}"`);
      expect(sink).toContain('auth.token = "${BETTERSTACK_SOURCE_TOKEN}"');
      expect(alone.id).toEqual(source.id);
      expect((yield* getSource(source.id))?.sourceGroupId ?? null).toBeNull();
      yield* stack.destroy();
      expect(yield* getSource(source.id)).toBeUndefined();
    }),
  options,
);

offline(
  "a custom bucket is sent on create, rotates its key pair in place, and refuses other changes",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const bucket = {
        endpoint: "https://s3.example.com/archive",
        accessKeyId: Redacted.make("AKIAOLD"),
        secretAccessKey: Redacted.make("old-secret"),
        keepDataAfterRetention: true,
      };
      const props = (customBucket: typeof bucket) => ({
        name: name("source-bucket"),
        platform: "http",
        customBucket,
      });
      const created = yield* stack.deploy(BetterStack.Telemetry.Source("Bucket", props(bucket)));
      const createBody = mock
        .requests()
        .find(
          (r) =>
            r.operationId === "create_source" &&
            (r.body as { name?: string }).name === name("source-bucket"),
        )?.body as {
        custom_bucket?: Record<string, unknown>;
      };
      expect(createBody.custom_bucket?.endpoint).toEqual(bucket.endpoint);
      expect(createBody.custom_bucket?.secret_access_key).toEqual("old-secret");

      // No-op: the secret is never returned, so nothing is sent.
      const before = writes();
      yield* stack.deploy(BetterStack.Telemetry.Source("Bucket", props(bucket)));
      expect(writes()).toEqual(before);

      // Rotation: only the key pair is sent.
      const mark = mock.mark();
      const rotated = {
        ...bucket,
        accessKeyId: Redacted.make("AKIANEW"),
        secretAccessKey: Redacted.make("new-secret"),
      };
      yield* stack.deploy(BetterStack.Telemetry.Source("Bucket", props(rotated)));
      const patches = mock
        .requests({ since: mark })
        .filter((r) => r.method === "PATCH" && r.path.endsWith(`/${created.id}`));
      expect(patches.map((r) => r.body)).toEqual([
        { custom_bucket: { access_key_id: "AKIANEW", secret_access_key: "new-secret" } },
      ]);

      // Moving the bucket can't happen in place.
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Telemetry.Source(
            "Bucket",
            props({ ...rotated, endpoint: "https://s3.example.com/other" }),
          ),
        ),
      );
      expect(error._tag).toEqual("CustomBucketImmutable");
      expect((yield* getSource(created.id))?.id).toEqual(created.id);
      yield* stack.destroy();
    }),
  offlineOptions,
);

offline(
  "changing teamId replaces the source",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Telemetry.Source("Team", { platform: "http", teamId: "t1001" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Telemetry.Source("Team", { platform: "http", teamId: "t1002" }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.teamId).toEqual("t1002");
      const left = mock
        .all("telemetry", "source")
        .filter((record) => !record.deleted && record.attributes.team_id === "t1001");
      expect(left).toEqual([]);
      yield* stack.destroy();
    }),
  offlineOptions,
);

offline(
  "writing the dataRegion the server already defaulted is no change, never a replace",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { name: name("source-region-default"), platform: "http" as const };
      const created = yield* stack.deploy(BetterStack.Telemetry.Source("Src", props));
      // The live API answers its default region on create; the mock leaves it out, so set it
      // on the object and let drift repair record it, as a create response would.
      mock.update("telemetry", "source", created.id, { data_region: "us" });
      yield* Drift.repair({ name: stack.name, stage: stack.stage }).pipe(
        Effect.provide(stack.state),
      );
      const mark = mock.mark();
      const again = yield* stack.deploy(
        BetterStack.Telemetry.Source("Src", { ...props, dataRegion: "us" }),
      );
      expect(again.id).toEqual(created.id);
      expect(mock.requests({ since: mark }).filter((r) => r.method === "DELETE")).toEqual([]);
      yield* stack.destroy();
    }),
  offlineOptions,
);

offline(
  "an in-place source change leaves what binds its token and ingest URL untouched",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const sourceName = name("source-stables");
      // Anything bound to the token, ingesting host or ingest URL (a host's environment, a
      // collector config): here a group whose name carries them.
      const program = (suffix: string) =>
        Effect.gen(function* () {
          const source = yield* BetterStack.Telemetry.Source("Src", {
            name: `${sourceName}${suffix}`,
            platform: "http",
          });
          const bound = yield* BetterStack.Incidents.MonitorGroup("Bound", {
            name: Output.interpolate`${sourceName} ${source.ingestUrl} ${source.ingestingHost} ${source.cluster}`,
          });
          return { source, bound };
        });
      const first = yield* stack.deploy(program(""));
      // A rename is in place: the token, host and URL are known at plan time, so only the
      // source is planned; what binds them is not redeployed.
      const plan = yield* stack.plan(program("-renamed"));
      expect(
        Object.entries<any>(plan.resources ?? {}).map(([fqn, node]) => [fqn, node?.action]),
      ).toEqual([
        ["Src", "update"],
        ["Bound", "noop"],
      ]);
      const mark = mock.mark();
      const renamed = yield* stack.deploy(program("-renamed"));
      expect(renamed.source.id).toEqual(first.source.id);
      expect(renamed.bound.id).toEqual(first.bound.id);
      expect(mock.requests({ since: mark, writes: true }).map((r) => r.operationId)).toEqual([
        "update_source",
      ]);
      yield* stack.destroy();
    }),
  offlineOptions,
);

offline(
  "connectedSourceIds compare against the previous deploy, not the live list the API extends",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const base = name("source-connected");
      const program = (suffix: string) =>
        Effect.gen(function* () {
          const other = yield* BetterStack.Telemetry.Source("Other", {
            name: `${base}-other`,
            platform: "http",
          });
          // A connection needs an OpenTelemetry source on one side (live rule).
          return yield* BetterStack.Telemetry.Source("Main", {
            name: `${base}${suffix}`,
            platform: "open_telemetry",
            connectedSourceIds: [other.id],
          });
        });
      const created = yield* stack.deploy(program(""));
      // The API also lists a source connected from the other side.
      const live = mock.get("telemetry", "source", created.id)!.attributes;
      mock.update("telemetry", "source", created.id, {
        connected_source_ids: [...((live.connected_source_ids as unknown[]) ?? []), 999],
      });
      const mark = mock.mark();
      yield* stack.deploy(program("-renamed"));
      const sent = mock
        .requests({ since: mark, operationId: "update_source" })
        .map((r) => r.body as Record<string, unknown>);
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.some((body) => "connected_source_ids" in body)).toEqual(false);
      yield* stack.destroy();
    }),
  offlineOptions,
);

run(
  "connectedSourceIds are sent on create and changed in place",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const program = (connect: "one" | "both" | "other") =>
        Effect.gen(function* () {
          const a = yield* BetterStack.Telemetry.Source("A", {
            name: name("source-connect-a"),
            platform: "vector",
          });
          const b = yield* BetterStack.Telemetry.Source("B", {
            name: name("source-connect-b"),
            platform: "vector",
          });
          // A connection needs an OpenTelemetry source on one side (live rule).
          const hub = yield* BetterStack.Telemetry.Source("Hub", {
            name: name("source-connect-hub"),
            platform: "open_telemetry",
            connectedSourceIds: { one: [a.id], both: [a.id, b.id], other: [b.id] }[connect],
          });
          return { a, b, hub };
        });
      const first = yield* stack.deploy(program("one"));
      expect((yield* getSource(first.hub.id))?.connectedSourceIds).toEqual([first.a.id]);
      const before = writes();
      yield* stack.deploy(program("one"));
      expect(writes()).toEqual(before);
      const second = yield* stack.deploy(program("both"));
      expect(second.hub.id).toEqual(first.hub.id);
      expect([...((yield* getSource(first.hub.id))?.connectedSourceIds ?? [])].sort()).toEqual(
        [first.a.id, first.b.id].sort(),
      );
      // The API only adds to the list, so dropping one takes a disconnect first.
      yield* stack.deploy(program("other"));
      expect((yield* getSource(first.hub.id))?.connectedSourceIds).toEqual([first.b.id]);
      yield* stack.destroy();
    }),
  options,
);

run(
  "connecting two sources neither of which is OpenTelemetry fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          Effect.gen(function* () {
            const a = yield* BetterStack.Telemetry.Source("Plain", {
              name: name("source-connect-plain"),
              platform: "vector",
            });
            return yield* BetterStack.Telemetry.Source("PlainHub", {
              name: name("source-connect-plain-hub"),
              platform: "vector",
              connectedSourceIds: [a.id],
            });
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

offline(
  "removing customBucket from the config leaves the bucket in place; null fails",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const bucket = {
        endpoint: "https://s3.example.com/kept",
        accessKeyId: Redacted.make("AKIAKEEP"),
        secretAccessKey: Redacted.make("keep-secret"),
        keepDataAfterRetention: true,
      };
      const sourceName = name("source-bucket-removed");
      const created = yield* stack.deploy(
        BetterStack.Telemetry.Source("Kept", {
          name: sourceName,
          platform: "http",
          customBucket: bucket,
        }),
      );
      // Left out: the bucket can't be detached, so nothing about it is sent.
      const mark = mock.mark();
      const kept = yield* stack.deploy(
        BetterStack.Telemetry.Source("Kept", { name: `${sourceName}-2`, platform: "http" }),
      );
      expect(kept.id).toEqual(created.id);
      expect(
        mock
          .requests({ since: mark, writes: true })
          .some((r) => "custom_bucket" in ((r.body as Record<string, unknown>) ?? {})),
      ).toEqual(false);
      // Asking for no bucket is a change the API can't make.
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Telemetry.Source("Kept", {
            name: `${sourceName}-2`,
            platform: "http",
            customBucket: null,
          }),
        ),
      );
      expect(error._tag).toEqual("CustomBucketImmutable");
      yield* stack.destroy();
    }),
  offlineOptions,
);

// A new source's ingesting host refuses its token for its first seconds (live:
// 401 {"error": "Unauthorized"} for 1-4 s after create, 2026-12-01). The mock
// reproduces it with `ingestWarmup`: the create must not return before the
// host accepts the token, and must write nothing while it checks.
const warming = isolated("ingest-warmup");
warming.test.provider.skipIf(mode !== "offline")(
  "a new source is only reported created once its ingesting host accepts the token (nothing written)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      warming.mock.configure({ ingestWarmup: 2 });
      const source = yield* stack.deploy(
        BetterStack.Telemetry.Source("Warm", {
          name: name("source-warmup"),
          platform: "http",
        }),
      );
      // The readiness check sent empty batches only: nothing was ingested.
      expect(warming.mock.ingested(String(source.id)).logs).toEqual([]);
      // The very first event a host sends after the deploy is accepted
      // (without the wait it would get the warm-up's 401).
      const token = source.token as Redacted.Redacted<string>;
      yield* Ingest.ingestLogs({ events: [{ message: "first" }] }).pipe(
        Effect.provide(fromSource({ token, ingestingHost: source.ingestingHost! })),
        Effect.provide(FetchHttpClient.layer),
      );
      expect(warming.mock.ingested(String(source.id)).logs).toEqual([{ message: "first" }]);
      yield* stack.destroy();
    }),
  offlineOptions,
);
