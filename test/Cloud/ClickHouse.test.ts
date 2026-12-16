import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Drift from "alchemy/Drift";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as CredsRedacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import { withoutOwner } from "../../src/internal/ownership.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, forFile, mock, mode, name, providers, sdk } from "../support/index.ts";
import { isolated as credsAccount } from "../support/index.ts";

/** Offline: poll every few milliseconds, give up after 2 seconds (the timeout cases rely on it). */
const waits =
  mode === "offline"
    ? Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } })
    : Layer.empty;

const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });
const adopting = Test.make({ providers: providers().pipe(Layer.provide(waits)), adopt: true });

/**
 * A mock account of its own, for a test that turns a knob (`setPolls`):
 * tests in one file run concurrently, and knobs are per account.
 */
const isolated = (tag: string) => {
  const bound = forFile(`${import.meta.path}.${tag}`);
  return {
    ...bound,
    test: Test.make({ providers: bound.providers().pipe(Layer.provide(waits)) }).test,
  };
};
const waitFailed = isolated("wait-failed");
const waitTimeout = isolated("wait-timeout");
const rescaleFails = isolated("rescale-fails");
const rejected = isolated("rejected");

// Managed ClickHouse bills: live runs need BETTERSTACK_TEST_CLOUD_BILLABLE=1 (owner's go-ahead only).
const run = test.provider.skipIf(!enabled.cloudBillable);
const offline = test.provider.skipIf(mode !== "offline");
const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 3_600_000 : 60_000,
};
const unit = { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 };

// Cloud creates need a team. Live runs take it from the credentials; the mock's account is `t1`.
const team = mode === "offline" ? { teamId: "t1" } : {};

/** The instance as the API answers it, `undefined` once it is gone (404 or `destroyed`). */
const getClickHouse = (id: string) =>
  sdk(Cloud.getClickhouse({ id })).pipe(
    Effect.map((ch) => (ch.status === "destroyed" ? undefined : ch)),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/**
 * Write requests the mock has seen for one object: addressed by its id, or a
 * create carrying its name (offline only; other tests write concurrently).
 */
const writes = (id: string, objectName: string) =>
  mode === "offline"
    ? mock
        .requests()
        .filter(
          (r) =>
            r.method !== "GET" &&
            (r.path.includes(`/${id}`) ||
              (r.body as { name?: unknown } | null)?.name === objectName),
        ).length
    : 0;

/** Requests to one operation on one instance (offline only). */
const calls = (operationId: string, id: string, requests = mock.requests()) =>
  requests.filter((r) => r.operationId === operationId && r.path.includes(`/${id}`)).length;

run(
  "create, no-op, update, rescale, upgrade, networks and firewalls, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const chName = name("clickhouse");
      const stackOf = (props: {
        type: string;
        engineVersion?: string;
        metadata?: Record<string, string>;
        timezone?: string;
        networks: ReadonlyArray<"a" | "b">;
        firewall: boolean;
      }) =>
        Effect.gen(function* () {
          const a = yield* BetterStack.Cloud.Network("NetA", {
            ...team,
            ipPrefix: "10.81.0.0",
            ipPrefixLength: 24,
          });
          const b = yield* BetterStack.Cloud.Network("NetB", {
            ...team,
            ipPrefix: "10.82.0.0",
            ipPrefixLength: 24,
          });
          const firewall = yield* BetterStack.Cloud.Firewall("Fw", { ...team });
          const ids = { a: a.id, b: b.id };
          return yield* BetterStack.Cloud.ClickHouse("Analytics", {
            ...team,
            name: chName,
            type: props.type,
            engineVersion: props.engineVersion,
            metadata: props.metadata,
            timezone: props.timezone,
            networkIds: props.networks.map((n) => ids[n]),
            firewallIds: props.firewall ? [firewall.id] : [],
          });
        });

      // Create: blocks until running, with the connection details.
      const created = yield* stack.deploy(
        stackOf({ type: "CH1", metadata: { env: "test" }, networks: ["a"], firewall: false }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(chName);
      expect(created.status).toEqual("running");
      expect(created.type).toEqual("CH1");
      expect(created.networkIds?.length).toEqual(1);
      expect(created.host).toEqual(created.endpoint?.hostname);
      expect(created.httpsUrl).toEqual(
        `https://${created.endpoint?.hostname}:${created.endpoint?.ports?.https}`,
      );
      // The admin password is an attribute, Redacted (see the credentials tests below).
      expect(CredsRedacted.isRedacted(created.password)).toEqual(true);
      const live = yield* getClickHouse(created.id);
      expect(live?.status).toEqual("running");
      expect(withoutOwner(live?.metadata)).toEqual({ env: "test" });
      if (mode === "offline") {
        // Polled until running: at least one read answered `provisioning` first.
        expect(calls("get_clickhouse", created.id)).toBeGreaterThanOrEqual(2);
      }

      // No-op redeploy: no write reaches the API
      const before = writes(created.id, chName);
      yield* stack.deploy(
        stackOf({ type: "CH1", metadata: { env: "test" }, networks: ["a"], firewall: false }),
      );
      expect(writes(created.id, chName)).toEqual(before);

      // Update in place (metadata, timezone)
      const updated = yield* stack.deploy(
        stackOf({
          type: "CH1",
          metadata: { env: "prod" },
          timezone: "Europe/Prague",
          networks: ["a"],
          firewall: false,
        }),
      );
      expect(updated.id).toEqual(created.id);
      expect(withoutOwner((yield* getClickHouse(created.id))?.metadata)).toEqual({ env: "prod" });
      expect((yield* getClickHouse(created.id))?.timezone).toEqual("Europe/Prague");

      // Networks and firewalls: swap a for b, attach the firewall
      const attached = yield* stack.deploy(
        stackOf({
          type: "CH1",
          metadata: { env: "prod" },
          timezone: "Europe/Prague",
          networks: ["b"],
          firewall: true,
        }),
      );
      expect(attached.id).toEqual(created.id);
      const [networkA] = created.networkIds!;
      const afterAttach = yield* getClickHouse(created.id);
      expect(afterAttach?.networkIds).toEqual(attached.networkIds);
      const prefixes = yield* Effect.forEach(afterAttach?.networkIds ?? [], (id) =>
        sdk(Cloud.getNetwork({ id })).pipe(Effect.map((network) => network.ipPrefix)),
      );
      expect(prefixes).toContain("10.82.0.0");
      expect(afterAttach?.firewallIds?.length).toEqual(1);
      if (mode === "live") {
        expect(afterAttach?.networkIds).not.toContain(networkA);
      } else {
        expect(calls("attach_clickhouse_network", created.id)).toEqual(1);
        expect(calls("attach_clickhouse_firewall", created.id)).toEqual(1);
        // The detach of network a, addressed by its id in the path. (The mock answers it
        // but does not apply it: its `applyChange` reads the item of an Items change from
        // the body even for the DELETE endpoint whose item is the `{network_id}` path var.)
        expect(
          mock
            .requests()
            .filter(
              (r) =>
                r.operationId === "detach_clickhouse_network" &&
                r.path === `/v1/clickhouse/${created.id}/networks/${networkA}`,
            ).length,
        ).toEqual(1);
      }

      // Rescale: waits until running on the new plan
      const rescaled = yield* stack.deploy(
        stackOf({
          type: "CH2",
          metadata: { env: "prod" },
          timezone: "Europe/Prague",
          networks: ["b"],
          firewall: true,
        }),
      );
      expect(rescaled.id).toEqual(created.id);
      expect(rescaled.type).toEqual("CH2");
      expect(rescaled.status).toEqual("running");
      expect((yield* getClickHouse(created.id))?.type).toEqual("CH2");

      // Upgrade: waits until running on the new version
      const upgraded = yield* stack.deploy(
        stackOf({
          type: "CH2",
          engineVersion: "26.9",
          metadata: { env: "prod" },
          timezone: "Europe/Prague",
          networks: ["b"],
          firewall: true,
        }),
      );
      expect(upgraded.engineVersion).toEqual("26.9");
      expect((yield* getClickHouse(created.id))?.engineVersion).toEqual("26.9");
      if (mode === "offline") {
        expect(calls("rescale_clickhouse", created.id)).toEqual(1);
        expect(calls("upgrade_clickhouse", created.id)).toEqual(1);
      }

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.ClickHouse);
      expect((yield* provider.list()).map((ch) => ch.id)).toContain(created.id);
      const found = yield* provider.lookup!({ id: created.id });
      expect(found?.name).toEqual(chName);
      expect(found?.host).toEqual(created.host);

      // Delete: the instance keeps answering `destroyed` for a while; that is gone.
      yield* stack.destroy();
      expect(yield* getClickHouse(created.id)).toBeUndefined();
    }),
  options,
);

offline(
  "a replace that keeps the explicit name deletes first",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const chName = name("clickhouse-replace");
      const first = yield* stack.deploy(
        BetterStack.Cloud.ClickHouse("Ch", { teamId: "t1", name: chName, type: "CH1" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Cloud.ClickHouse("Ch", { teamId: "t2", name: chName, type: "CH1" }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.teamId).toEqual("t2");
      expect(yield* getClickHouse(first.id)).toBeUndefined();
      // The old instance was deleted before the new one was created.
      const order = mock
        .requests()
        .filter(
          (r) =>
            (r.operationId === "create_clickhouse" &&
              (r.body as { name?: string }).name === chName) ||
            (r.operationId === "delete_clickhouse" && r.path.endsWith(`/${first.id}`)),
        )
        .map((r) => r.operationId);
      expect(order).toEqual(["create_clickhouse", "delete_clickhouse", "create_clickhouse"]);
      yield* stack.destroy();
      expect(yield* getClickHouse(second.id)).toBeUndefined();
    }),
  unit,
);

run(
  "an instance deleted out of band (still answering destroyed) is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Cloud.ClickHouse("Ch", {
          ...team,
          name: name("clickhouse-oob"),
          type: "CH1",
          metadata: { a: "1" },
        }),
      );
      yield* sdk(Cloud.deleteClickhouse({ id: first.id }));
      // The delete is asynchronous (202): reads until it answers `destroyed` (or 404).
      yield* sdk(Cloud.getClickhouse({ id: first.id })).pipe(
        Effect.repeat({ until: (o) => o.status === "destroyed", times: 5 }),
        Effect.catchTag("NotFound", () => Effect.void),
      );
      expect((yield* sdk(Cloud.getClickhouse({ id: first.id }))).status).toEqual("destroyed");
      const again = yield* stack.deploy(
        BetterStack.Cloud.ClickHouse("Ch", {
          ...team,
          name: name("clickhouse-oob"),
          type: "CH1",
          metadata: { a: "2" },
        }),
      );
      expect(again.id).not.toEqual(first.id);
      expect(again.status).toEqual("running");
      expect(withoutOwner((yield* getClickHouse(again.id))?.metadata)).toEqual({ a: "2" });
      yield* stack.destroy();
      expect(yield* getClickHouse(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloudBillable)(
  "an existing instance with the same name is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const chName = name("clickhouse-adopt");
      const outside = yield* sdk(
        Cloud.createClickhouse({
          ...team,
          name: chName,
          type: "CH1",
        } as Cloud.CreateClickhouseRequest),
      );
      const id = String(outside.id);
      const adopted = yield* stack.deploy(
        BetterStack.Cloud.ClickHouse("Ch", {
          ...team,
          name: chName,
          type: "CH1",
          metadata: { owner: "stack" },
        }),
      );
      expect(adopted.id).toEqual(id);
      // Adopting waits for the instance to settle.
      expect(adopted.status).toEqual("running");
      expect(withoutOwner((yield* getClickHouse(id))?.metadata)).toEqual({ owner: "stack" });
      yield* stack.destroy();
      expect(yield* getClickHouse(id)).toBeUndefined();
    }),
  options,
);

rejected.test.provider.skipIf(!enabled.cloudBillable)(
  "a rejected create fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The manual spec can't enumerate plans, so offline the mock is told to refuse it.
      if (mode === "offline") {
        rejected.mock.failNext({ operationId: "create_clickhouse" }, { status: 422 });
      }
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Cloud.ClickHouse("Bad", { ...team, type: "NOT-A-PLAN" })),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

waitFailed.test.provider.skipIf(mode !== "offline")(
  "a create that ends failed is a typed WaitFailed",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      waitFailed.mock.setPolls({ create_clickhouse: 1000 });
      const fiber = yield* Effect.forkChild(
        Effect.flip(
          stack.deploy(
            BetterStack.Cloud.ClickHouse("Failing", {
              teamId: "t1",
              name: name("clickhouse-failed"),
              type: "CH1",
            }),
          ),
        ),
      );
      // Once the create landed, the instance fails while the deploy is polling it.
      const record = yield* Effect.gen(function* () {
        for (let i = 0; i < 200; i++) {
          const found = waitFailed.mock
            .all("cloud", "clickhouse")
            .find((r) => r.attributes.name === name("clickhouse-failed"));
          if (found !== undefined) return found;
          yield* Effect.sleep("5 millis");
        }
        return yield* Effect.die(new Error("the create never reached the mock"));
      });
      waitFailed.mock.update("cloud", "clickhouse", record.id, {
        status: "failed",
        status_message: "no capacity",
      });
      const error = yield* Fiber.join(fiber);
      expect(error._tag).toEqual("WaitFailed");
      expect((error as { phase?: string }).phase).toEqual("create");
      waitFailed.mock.setPolls({});
      yield* stack.destroy();
    }),
  unit,
);

waitTimeout.test.provider.skipIf(mode !== "offline")(
  "a create that never settles is a typed WaitTimeout",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      waitTimeout.mock.setPolls({ create_clickhouse: 100_000 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.ClickHouse("Slow", {
            teamId: "t1",
            name: name("clickhouse-slow"),
            type: "CH1",
          }),
        ),
      );
      expect(error._tag).toEqual("WaitTimeout");
      expect((error as { phase?: string }).phase).toEqual("create");
      waitTimeout.mock.setPolls({});
      yield* stack.destroy();
    }),
  unit,
);

for (const [label, settled] of [
  ["on the old plan", { type: "CH1", status_message: "not enough capacity for CH3" }],
  [
    "on the new plan, saying it did not complete",
    {
      type: "CH3",
      status_message:
        "the rescale did not complete; the member may still be resizing — contact support if this persists",
    },
  ],
] as const)
  rescaleFails.test.provider.skipIf(mode !== "offline")(
    `a rescale that comes back ${label} is a typed WaitFailed`,
    (stack) =>
      Effect.gen(function* () {
        yield* stack.destroy();
        const chName = name(`clickhouse-rescale-fails-${settled.type.toLowerCase()}`);
        const created = yield* stack.deploy(
          BetterStack.Cloud.ClickHouse("Ch", { teamId: "t1", name: chName, type: "CH1" }),
        );
        rescaleFails.mock.setPolls({ rescale_clickhouse: 100_000 });
        const fiber = yield* Effect.forkChild(
          Effect.flip(
            stack.deploy(
              BetterStack.Cloud.ClickHouse("Ch", { teamId: "t1", name: chName, type: "CH3" }),
            ),
          ),
        );
        // Once the rescale started, the API gives up: running, with a reason.
        yield* Effect.gen(function* () {
          for (
            let i = 0;
            i < 200 && calls("rescale_clickhouse", created.id, rescaleFails.mock.requests()) === 0;
            i++
          ) {
            yield* Effect.sleep("5 millis");
          }
        });
        expect(calls("rescale_clickhouse", created.id, rescaleFails.mock.requests())).toEqual(1);
        rescaleFails.mock.update("cloud", "clickhouse", created.id, {
          status: "running",
          ...settled,
        });
        const error = yield* Fiber.join(fiber);
        expect(error._tag).toEqual("WaitFailed");
        expect((error as { phase?: string }).phase).toEqual("type");
        rescaleFails.mock.setPolls({});
        yield* stack.destroy();
        expect((yield* rescaleFails.sdk(Cloud.getClickhouse({ id: created.id }))).status).toEqual(
          "destroyed",
        );
      }),
    unit,
  );

offline(
  "swapping the one firewall detaches the old one before attaching the new one",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const chName = name("clickhouse-firewall-swap");
      const stackOf = (use: "a" | "b") =>
        Effect.gen(function* () {
          const a = yield* BetterStack.Cloud.Firewall("FwA", { ...team });
          const b = yield* BetterStack.Cloud.Firewall("FwB", { ...team });
          const ch = yield* BetterStack.Cloud.ClickHouse("Ch", {
            ...team,
            name: chName,
            type: "CH1",
            firewallIds: [use === "a" ? a.id : b.id],
          });
          return { a: a.id, b: b.id, ch };
        });
      const first = yield* stack.deploy(stackOf("a"));
      expect(first.ch.firewallIds).toEqual([first.a]);
      const mark = mock.mark();
      yield* stack.deploy(stackOf("b"));
      const actions = mock
        .requests({ since: mark })
        .filter((r) => r.path.startsWith(`/v1/clickhouse/${first.ch.id}/firewalls`))
        .map((r) =>
          r.method === "POST"
            ? `add ${(r.body as { firewall_id?: string }).firewall_id}`
            : `remove ${r.path.split("/").at(-1)}`,
        );
      // Detached first; crud's own remove afterwards finds it already gone.
      expect(actions.slice(0, 2)).toEqual([`remove ${first.a}`, `add ${first.b}`]);
      yield* stack.destroy();
    }),
  unit,
);

offline(
  "the documentation examples plan",
  (stack) =>
    Effect.gen(function* () {
      const examples = [
        Effect.gen(function* () {
          const network = yield* BetterStack.Cloud.Network("private", {
            ipPrefix: "10.0.0.0",
            ipPrefixLength: 24,
          });
          const analytics = yield* BetterStack.Cloud.ClickHouse("analytics", {
            type: "CH1",
            networkIds: [network.id],
          });
          return analytics;
        }),
        Effect.gen(function* () {
          yield* BetterStack.Cloud.ClickHouse("events", {
            name: "events",
            type: "CH2",
            publicAccess: true,
            timezone: "Europe/Prague",
            term: "monthly",
          });
        }),
        Effect.gen(function* () {
          // Was "CH1": the deploy rescales and waits until the instance runs on CH2.
          yield* BetterStack.Cloud.ClickHouse("analytics", { type: "CH2" });
        }),
      ];
      const plans = [];
      for (const example of examples) plans.push(yield* stack.plan(example));
      expect(plans.map((plan) => Object.keys(plan.resources).sort())).toEqual([
        ["analytics", "private"],
        ["events"],
        ["analytics"],
      ]);
      // The JSDoc lookup example, type-checked only: a lookup resolves during a deploy
      // (see the list and lookup cases above), and this id doesn't exist.
      void BetterStack.Cloud.ClickHouse.lookup({ id: "42" });
    }),
  unit,
);

// ---------------------------------------------------------------------------
// Credentials: the connection attributes from the credentials endpoint
// ---------------------------------------------------------------------------

/** A secret as the SDK answers it (`Redacted` or a string), in clear, for comparison only. */
const credsReveal = (value: unknown): unknown =>
  CredsRedacted.isRedacted(value) ? CredsRedacted.value(value) : value;

/** A stack holding the resource under test, logical id `Creds` (with its parent, if any). */
const credsStack = (suffix: string, extra: Record<string, unknown> = {}) =>
  BetterStack.Cloud.ClickHouse("Creds", {
    ...team,
    name: name(`clickhouse-creds-${suffix}`),
    type: "CH1",
    ...extra,
  });

/** The live credentials of `target`, through the SDK. */
const credsOf = (target: any) => sdk(Cloud.credentialsClickhouse({ id: target.id }));

/** The secret attributes and the credentials member each one carries. */
const credsSecrets = (attrs: any, live: any): ReadonlyArray<[string, unknown, unknown]> => [
  ["password", attrs.password, live.password],
  ["connectionUri", attrs.connectionUri, live.uri],
];

/** The plain attributes and the credentials member each one carries. */
const credsPlain = (attrs: any, live: any): ReadonlyArray<[string, unknown, unknown]> => [
  ["user", attrs.user, live.user],
  ["database", attrs.database, live.database],
  ["caCertificate", attrs.caCertificate, live.caCertificate],
];

/** Write requests against the object since `mark` (offline only). */
const credsCalls = (account: { mock: typeof mock }, path: string, mark: number) =>
  account.mock
    .requests({ since: mark, writes: true })
    .filter((r) => r.path === path || r.path.startsWith(`${path}/`))
    .map((r) => r.operationId);

run(
  "credentials: attributes match the API after create, secrets Redacted and never serialized",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(credsStack("attrs"));
      const live = yield* credsOf(created);
      const json = JSON.stringify(created);
      for (const [key, attr, value] of credsSecrets(created, live)) {
        // Present, Redacted, the API's value, and nowhere in the serialized attributes.
        expect([key, CredsRedacted.isRedacted(attr)]).toEqual([key, true]);
        expect([key, credsReveal(attr)]).toEqual([key, credsReveal(value)]);
        expect(String(credsReveal(value)).length).toBeGreaterThan(0);
        expect(json).not.toContain(String(credsReveal(value)));
        expect(String(attr)).not.toContain(String(credsReveal(value)));
      }
      for (const [key, attr, value] of credsPlain(created, live)) {
        expect([key, attr]).toEqual([key, value]);
      }
      // A redeploy with the same props makes no write and plans nothing.
      const mark = mode === "offline" ? mock.mark() : 0;
      const again = yield* stack.deploy(credsStack("attrs"));
      if (mode === "offline") {
        expect(mock.requests({ since: mark, writes: true })).toEqual([]);
      }
      // The secrets survive the state round trip still Redacted.
      for (const [key, attr] of credsSecrets(again, live)) {
        expect([key, CredsRedacted.isRedacted(attr)]).toEqual([key, true]);
      }
      const plan = yield* stack.plan(credsStack("attrs"));
      expect((plan.resources as Record<string, { action?: string }>).Creds?.action).toEqual("noop");
      yield* stack.destroy();
    }),
  options,
);

run(
  "credentials: a rotation made elsewhere is read on the next deploy, without a replace",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(credsStack("elsewhere"));
      const before = credsReveal(credsSecrets(created, {})[0]![1]);
      // Rotated in the console / CLI: the props didn't change.
      yield* sdk(Cloud.rotateClickhouseCredentials({ id: created.id }));
      const plan = yield* stack.plan(credsStack("elsewhere"));
      expect((plan.resources as Record<string, { action?: string }>).Creds?.action).toEqual(
        "update",
      );
      const mark = mode === "offline" ? mock.mark() : 0;
      const after = yield* stack.deploy(credsStack("elsewhere"));
      expect(after.id).toEqual(created.id);
      const live = yield* credsOf(after);
      const [, attr, value] = credsSecrets(after, live)[0]!;
      expect(credsReveal(attr)).toEqual(credsReveal(value));
      expect(credsReveal(attr)).not.toEqual(before);
      if (mode === "offline") {
        // Only reads: nothing created, deleted or rotated by the deploy.
        expect(mock.requests({ since: mark, writes: true })).toEqual([]);
      }
      expect(
        (
          (yield* stack.plan(credsStack("elsewhere"))).resources as Record<
            string,
            { action?: string }
          >
        ).Creds?.action,
      ).toEqual("noop");
      yield* stack.destroy();
    }),
  options,
);

run(
  "credentials: rotateCredentials rotates once per new value, never on create",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const mark = mode === "offline" ? mock.mark() : 0;
      const created = yield* stack.deploy(credsStack("keeper", { rotateCredentials: "v1" }));
      const path = `/v1/clickhouse/${created.id}`;
      const rotations = () =>
        mode === "offline"
          ? credsCalls({ mock }, path, mark).filter((op) => op === "rotate_clickhouse_credentials")
              .length
          : undefined;
      if (mode === "offline") expect(rotations()).toEqual(0);
      const first = credsReveal(credsSecrets(created, {})[0]![1]);
      const rotated = yield* stack.deploy(credsStack("keeper", { rotateCredentials: "v2" }));
      if (mode === "offline") expect(rotations()).toEqual(1);
      expect(rotated.id).toEqual(created.id);
      const live = yield* credsOf(rotated);
      const [, attr, value] = credsSecrets(rotated, live)[0]!;
      expect(credsReveal(attr)).toEqual(credsReveal(value));
      expect(credsReveal(attr)).not.toEqual(first);
      // Same value again, then the prop left out: no further rotation.
      yield* stack.deploy(credsStack("keeper", { rotateCredentials: "v2" }));
      yield* stack.deploy(credsStack("keeper"));
      if (mode === "offline") expect(rotations()).toEqual(1);
      yield* stack.destroy();
    }),
  options,
);

const credsBusy = credsAccount("creds-busy");
const credsBusyTest = Test.make({
  providers: credsBusy.providers().pipe(Layer.provide(waits)),
}).test;

credsBusyTest.provider.skipIf(mode !== "offline")(
  "credentials: a typed not-ready 409 is retried; a destroyed one is not; a read keeps the previous ones",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Not ready twice (`clickhouse_busy`), then served: the deploy succeeds.
      credsBusy.mock.failNext(
        { operationId: "credentials_clickhouse" },
        {
          status: 409,
          body: { error: { code: "clickhouse_busy", message: "Not ready." } },
          times: 2,
        },
      );
      const created = yield* stack.deploy(credsStack("busy"));
      const path = `/v1/clickhouse/${created.id}`;
      const fetches = () =>
        credsBusy.mock
          .requests({ operationId: "credentials_clickhouse" })
          .filter((r) => r.path.startsWith(path)).length;
      expect(fetches()).toEqual(3);
      expect(CredsRedacted.isRedacted(credsSecrets(created, {})[0]![1])).toEqual(true);

      // A read while the credentials are refused (an object being destroyed) keeps the previous ones.
      credsBusy.mock.failNext(
        { operationId: "credentials_clickhouse" },
        { status: 409, body: { error: { code: "clickhouse_destroyed", message: "Destroyed." } } },
      );
      const provider = yield* Provider.findProvider(BetterStack.Cloud.ClickHouse);
      const read = (yield* provider.read!({
        id: "Creds",
        instanceId: "creds",
        olds: {},
        output: created,
      } as any)) as any;
      expect(read?.id).toEqual(created.id);
      expect(credsReveal(credsSecrets(read, {})[0]![1])).toEqual(
        credsReveal(credsSecrets(created, {})[0]![1]),
      );

      // A deploy that needs them fails on `clickhouse_destroyed` at once (not retried).
      const before = fetches();
      credsBusy.mock.failNext(
        { operationId: "credentials_clickhouse" },
        { status: 409, body: { error: { code: "clickhouse_destroyed", message: "Destroyed." } } },
      );
      const error = yield* Effect.flip(
        stack.deploy(credsStack("busy", { metadata: { round: "2" } })),
      );
      expect(error._tag).toEqual("Conflict");
      expect(fetches()).toEqual(before + 1);
      // Its message carries no secret.
      expect(String((error as { message?: string }).message)).not.toContain(
        String(credsReveal(credsSecrets(created, {})[0]![1])),
      );

      // Destroy needs no credentials: it succeeds while they are refused.
      credsBusy.mock.failNext(
        { operationId: "credentials_clickhouse" },
        {
          status: 409,
          body: { error: { code: "clickhouse_destroyed", message: "Destroyed." } },
          times: 5,
        },
      );
      yield* stack.destroy();
    }),
  options,
);

offline(
  "a network detached out of band is attached again by drift repair (not by an unchanged deploy)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const program = Effect.gen(function* () {
        const net = yield* BetterStack.Cloud.Network("Net", {
          ...team,
          ipPrefix: "10.86.0.0",
          ipPrefixLength: 24,
        });
        const ch = yield* BetterStack.Cloud.ClickHouse("Ch", {
          ...team,
          name: name("clickhouse-drift"),
          type: "CH1",
          networkIds: [net.id],
        });
        return { net, ch };
      });
      const { net, ch } = yield* stack.deploy(program);
      yield* sdk(Cloud.detachClickhouseNetwork({ id: ch.id, networkId: net.id }));
      // An unchanged deploy plans a no-op: nothing reads the instance.
      yield* stack.deploy(program);
      expect((yield* getClickHouse(ch.id))?.networkIds ?? []).toEqual([]);
      // Drift repair reconciles against the live instance, whose networks it reads.
      const repaired = yield* Drift.repair({ name: stack.name, stage: stack.stage }).pipe(
        Effect.provide(stack.state),
      );
      expect(repaired.resources.Ch?.action).toEqual("repaired");
      expect((yield* getClickHouse(ch.id))?.networkIds).toEqual([net.id]);
      yield* stack.destroy();
    }),
  unit,
);

offline(
  "networks and firewalls left out of the config stay attached; [] detaches them (keptOnRemovalFields)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const network = yield* sdk(
        Cloud.createNetwork({
          ...team,
          name: name("clickhouse-kept-net"),
          ipPrefix: "10.91.0.0",
          ipPrefixLength: 24,
        } as Cloud.CreateNetworkRequest),
      );
      const firewall = yield* sdk(
        Cloud.createFirewall({ ...team, name: name("clickhouse-kept-fw") }),
      );
      const [netId, fwId] = [String(network.id), String(firewall.id)];
      const props = { ...team, name: name("clickhouse-kept"), type: "CH1" };
      const created = yield* stack.deploy(
        BetterStack.Cloud.ClickHouse("Kept", {
          ...props,
          networkIds: [netId],
          firewallIds: [fwId],
        }),
      );
      const detaches = (since: number) =>
        mock
          .requests({ since, writes: true })
          .filter((r) => /^detach_clickhouse_(network|firewall)$/.test(r.operationId ?? ""))
          .map((r) => r.path);

      // Both props removed (and an unrelated change, so the deploy reconciles): nothing detached.
      const mark = mock.mark();
      const kept = yield* stack.deploy(
        BetterStack.Cloud.ClickHouse("Kept", { ...props, metadata: { round: "2" } }),
      );
      expect(detaches(mark)).toEqual([]);
      expect(kept.networkIds).toEqual([netId]);
      expect(kept.firewallIds).toEqual([fwId]);

      // An explicit empty list detaches.
      const emptied = mock.mark();
      yield* stack.deploy(
        BetterStack.Cloud.ClickHouse("Kept", {
          ...props,
          metadata: { round: "2" },
          networkIds: [],
          firewallIds: [],
        }),
      );
      expect(detaches(emptied).sort()).toEqual(
        [
          `/v1/clickhouse/${created.id}/networks/${netId}`,
          `/v1/clickhouse/${created.id}/firewalls/${fwId}`,
        ].sort(),
      );
      yield* stack.destroy();
    }),
  unit,
);
