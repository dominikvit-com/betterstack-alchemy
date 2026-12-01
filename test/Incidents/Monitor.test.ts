import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import { enabled, isolated, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = {
  tags: ["provider:betterstack:incidents", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 300_000 : 60_000,
};
const run = test.provider.skipIf(!enabled.incidents);

/** The live monitor, or `undefined` once it is gone. */
const getMonitor = (id: string) =>
  sdk(Incidents.getMonitor({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

// Every monitor these tests create is paused with all alert channels off: the
// live run uses a real team, and nothing may notify a person (AGENTS.md, Tests).
const props = (overrides: Partial<BetterStack.Incidents.MonitorProps> = {}) => ({
  url: "https://example.com/health",
  monitorType: "status" as const,
  pronounceableName: name("monitor"),
  checkFrequency: 180,
  regions: ["us", "eu"],
  authUsername: "probe",
  authPassword: Redacted.make("not-a-real-password"),
  paused: true,
  call: false,
  sms: false,
  email: false,
  push: false,
  criticalAlert: false,
  ...overrides,
});

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create
      const created = yield* stack.deploy(BetterStack.Incidents.Monitor("Api", props()));
      expect(created.id).toEqual(expect.any(String));
      expect(created.url).toEqual("https://example.com/health");
      expect(created.monitorType).toEqual("status");
      expect(created.checkFrequency).toEqual(180);
      // Secrets come back Redacted; the write-only password never comes back.
      expect(Redacted.isRedacted(created.authUsername)).toEqual(true);
      expect("authPassword" in created).toEqual(false);
      const live = yield* getMonitor(created.id);
      expect(live?.pronounceableName).toEqual(name("monitor"));

      // No-op redeploy (write-only password included): no write reaches the API
      const before = writes();
      yield* stack.deploy(BetterStack.Incidents.Monitor("Api", props()));
      expect(writes()).toEqual(before);

      // Update in place
      const updated = yield* stack.deploy(
        BetterStack.Incidents.Monitor("Api", props({ checkFrequency: 300, paused: true })),
      );
      expect(updated.id).toEqual(created.id);
      expect(updated.checkFrequency).toEqual(300);
      const after = yield* getMonitor(created.id);
      expect(after?.checkFrequency).toEqual(300);
      expect(after?.paused).toEqual(true);

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Incidents.Monitor);
      expect((yield* provider.list()).map((monitor) => monitor.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.checkFrequency).toEqual(300);

      // Delete
      yield* stack.destroy();
      expect(yield* getMonitor(created.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "changing teamId replaces the monitor",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Incidents.Monitor("Api", props({ teamId: "t1001" })),
      );
      const second = yield* stack.deploy(
        BetterStack.Incidents.Monitor("Api", props({ teamId: "t1002" })),
      );
      expect(first.teamId).toEqual("t1001");
      expect(second.teamId).toEqual("t1002");
      // Ids are per team in the mock: check by team that the first one is gone.
      const live = (team: string) =>
        mock
          .all("incidents", "monitor")
          .filter((record) => !record.deleted && record.attributes.team_id === team);
      expect(live("t1001")).toEqual([]);
      expect(live("t1002").map((record) => record.id)).toEqual([second.id]);
      yield* stack.destroy();
      expect(live("t1002")).toEqual([]);
    }),
  { tags: ["provider:betterstack:incidents", "unit"], timeout: 60_000 },
);

run(
  "a monitor deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(BetterStack.Incidents.Monitor("Api", props()));
      yield* sdk(Incidents.deleteMonitor({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Incidents.Monitor("Api", props({ checkFrequency: 300 })),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getMonitor(again.id))?.checkFrequency).toEqual(300);
      yield* stack.destroy();
      expect(yield* getMonitor(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.incidents)(
  "an existing monitor with the same name and URL is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const pronounceableName = name("monitor-adopt");
      const outside = yield* sdk(
        Incidents.createMonitor({
          url: "https://example.com/adopt",
          monitorType: "status",
          pronounceableName,
          checkFrequency: 180,
        }),
      );
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.Monitor(
          "Api",
          props({ url: "https://example.com/adopt", pronounceableName, checkFrequency: 300 }),
        ),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getMonitor(outside.id))?.checkFrequency).toEqual(300);
      yield* stack.destroy();
      expect(yield* getMonitor(outside.id)).toBeUndefined();
    }),
  options,
);

run(
  "an invalid monitor type fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Incidents.Monitor("Bad", props({ monitorType: "not-a-monitor-type" })),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

/** Live-safe: nobody is ever notified by these monitors. */
const quiet = {
  paused: true,
  call: false,
  sms: false,
  email: false,
  push: false,
  criticalAlert: false,
} as const;

run(
  "removing a nullable prop sends null and clears it (nullOnRemove)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // `teamWait` is nullable and on every plan (domainExpiration/sslExpiration are plan-gated).
      const base = props({ pronounceableName: name("monitor-null-on-remove"), ...quiet });
      const created = yield* stack.deploy(
        BetterStack.Incidents.Monitor("Nullable", { ...base, teamWait: 180 }),
      );
      expect((yield* getMonitor(created.id))?.teamWait).toEqual(180);
      const mark = mode === "offline" ? mock.mark() : 0;
      yield* stack.deploy(BetterStack.Incidents.Monitor("Nullable", base));
      if (mode === "offline") {
        const patch = mock.requests({ since: mark, operationId: "update_monitor" }).at(-1);
        expect((patch?.body as Record<string, unknown>)?.team_wait).toEqual(null);
      }
      expect((yield* getMonitor(created.id))?.teamWait ?? null).toEqual(null);
      yield* stack.destroy();
    }),
  options,
);

// Entitlement probe: the live test team is on the free plan, which refuses
// domain/SSL expiration checks; offline, a free-plan mock account does too.
const freePlan = isolated("free-plan");
freePlan.test.provider.skipIf(!enabled.incidents)(
  "a plan-gated attribute (domainExpiration) on the free plan fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      if (mode === "offline") freePlan.mock.configure({ plan: "free" });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Incidents.Monitor(
            "Gated",
            props({
              pronounceableName: name("monitor-plan-gated"),
              ...quiet,
              domainExpiration: 14,
            }),
          ),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      expect(error.message).toEqual("Please upgrade your account before using these attributes");
      yield* stack.destroy();
    }),
  options,
);
