import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = {
  tags: ["provider:betterstack:incidents", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
};
const offline = { tags: ["provider:betterstack:incidents", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(!enabled.incidents);

/** The live heartbeat, or `undefined` once it is gone. */
const getHeartbeat = (id: string) =>
  sdk(Incidents.getHeartbeat({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** Live-safe: paused, and no channel that could reach a person. */
const quiet = {
  paused: true,
  call: false,
  sms: false,
  email: false,
  push: false,
  criticalAlert: false,
} as const;

const props = (overrides: Partial<BetterStack.Incidents.HeartbeatProps> = {}) => ({
  name: name("heartbeat"),
  period: 86400,
  grace: 7200,
  ...quiet,
  ...overrides,
});

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create
      const created = yield* stack.deploy(
        BetterStack.Incidents.Heartbeat("Backup", props({ sortIndex: 3, teamWait: 180 })),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(name("heartbeat"));
      expect(created.period).toEqual(86400);
      expect(created.grace).toEqual(7200);
      expect(created.paused).toEqual(true);
      expect(created.email).toEqual(false);
      // The ping URL is a secret.
      expect(Redacted.isRedacted(created.url)).toEqual(true);
      const live = yield* getHeartbeat(created.id);
      expect(live?.name).toEqual(name("heartbeat"));
      expect(live?.sortIndex).toEqual(3);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(
        BetterStack.Incidents.Heartbeat("Backup", props({ sortIndex: 3, teamWait: 180 })),
      );
      expect(writes()).toEqual(before);

      // Update in place; removing sortIndex and teamWait clears them with null
      const updated = yield* stack.deploy(
        BetterStack.Incidents.Heartbeat("Backup", props({ period: 3600, grace: 600 })),
      );
      expect(updated.id).toEqual(created.id);
      const after = yield* getHeartbeat(created.id);
      expect(after?.period).toEqual(3600);
      expect(after?.grace).toEqual(600);
      expect(after?.sortIndex).toBeNull();
      expect(after?.teamWait).toBeNull();

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Incidents.Heartbeat);
      expect((yield* provider.list()).map((heartbeat) => heartbeat.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.period).toEqual(3600);

      // Delete
      yield* stack.destroy();
      expect(yield* getHeartbeat(created.id)).toBeUndefined();
    }),
  options,
);

run(
  "a generated name is kept across updates",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { name: _, ...unnamed } = props();
      const created = yield* stack.deploy(BetterStack.Incidents.Heartbeat("Generated", unnamed));
      expect(created.name).toEqual(expect.stringMatching(/^[A-Za-z0-9]/));
      const updated = yield* stack.deploy(
        BetterStack.Incidents.Heartbeat("Generated", { ...unnamed, grace: 3600 }),
      );
      expect(updated.id).toEqual(created.id);
      expect(updated.name).toEqual(created.name);
      yield* stack.destroy();
      expect(yield* getHeartbeat(created.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "changing teamId replaces the heartbeat",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Incidents.Heartbeat(
          "Team",
          props({ name: name("heartbeat-team"), teamId: "t1001" }),
        ),
      );
      const second = yield* stack.deploy(
        BetterStack.Incidents.Heartbeat(
          "Team",
          props({ name: name("heartbeat-team"), teamId: "t1002" }),
        ),
      );
      expect(first.teamId).toEqual("t1001");
      expect(second.teamId).toEqual("t1002");
      const live = (team: string) =>
        mock
          .all("incidents", "heartbeat")
          .filter((record) => !record.deleted && record.attributes.team_id === team);
      expect(live("t1001")).toEqual([]);
      expect(live("t1002").map((record) => record.id)).toEqual([second.id]);
      yield* stack.destroy();
      expect(live("t1002")).toEqual([]);
    }),
  offline,
);

run(
  "a heartbeat deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Incidents.Heartbeat("Oob", props({ name: name("heartbeat-oob") })),
      );
      yield* sdk(Incidents.deleteHeartbeat({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Incidents.Heartbeat("Oob", props({ name: name("heartbeat-oob"), grace: 600 })),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getHeartbeat(again.id))?.grace).toEqual(600);
      yield* stack.destroy();
      expect(yield* getHeartbeat(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.incidents)(
  "an existing heartbeat with the same name is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const heartbeatName = name("heartbeat-adopt");
      const outside = yield* sdk(
        Incidents.createHeartbeat({ name: heartbeatName, period: 86400, grace: 7200, ...quiet }),
      );
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.Heartbeat("Adopt", props({ name: heartbeatName, grace: 3600 })),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getHeartbeat(outside.id))?.grace).toEqual(3600);
      yield* stack.destroy();
      expect(yield* getHeartbeat(outside.id)).toBeUndefined();
    }),
  options,
);

run(
  "a fractional period fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Incidents.Heartbeat(
            "Bad",
            props({ name: name("heartbeat-bad"), period: 1.5 }),
          ),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

/** Escalation policies need a paid plan; the live test team refuses them (see EscalationPolicy.test.ts). */
const policies = mode === "offline" || process.env.BETTERSTACK_TEST_ESCALATION_POLICIES === "1";

run(
  "a heartbeat joins a group (and an escalation policy) by reference, and leaves them with null",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const heartbeatName = name("heartbeat-ref");
      // Live-safe: a policy whose only step posts instructions (reaches nobody).
      const policyProps = {
        name: name("heartbeat-ref-policy"),
        steps: [{ type: "instructions" as const, waitBefore: 0, instructionsComment: "Check." }],
      };
      const { group, policy, heartbeat } = yield* stack.deploy(
        Effect.gen(function* () {
          const group = yield* BetterStack.Incidents.HeartbeatGroup("Workers", {
            name: name("heartbeat-ref-group"),
          });
          const policy = policies
            ? yield* BetterStack.Incidents.EscalationPolicy("Policy", policyProps)
            : undefined;
          const heartbeat = yield* BetterStack.Incidents.Heartbeat("Worker", {
            ...props({
              name: heartbeatName,
              period: 300,
              grace: 300,
              maintenanceDays: ["sat", "sun"],
              maintenanceFrom: "00:00:00",
              maintenanceTo: "06:00:00",
              maintenanceTimezone: "London",
            }),
            heartbeatGroupId: group.id,
            ...(policy ? { escalationPolicyId: policy.id } : {}),
          });
          return { group, policy, heartbeat };
        }),
      );
      expect(heartbeat.heartbeatGroupId).toEqual(group.id);
      const live = yield* getHeartbeat(heartbeat.id);
      expect(live?.heartbeatGroupId).toEqual(group.id);
      expect(live?.maintenanceDays).toEqual(["sat", "sun"]);
      if (policy) expect(live?.escalationPolicyId).toEqual(policy.id);

      // Dropping the references clears them on the heartbeat.
      const { alone } = yield* stack.deploy(
        Effect.gen(function* () {
          yield* BetterStack.Incidents.HeartbeatGroup("Workers", {
            name: name("heartbeat-ref-group"),
          });
          if (policies) yield* BetterStack.Incidents.EscalationPolicy("Policy", policyProps);
          const alone = yield* BetterStack.Incidents.Heartbeat(
            "Worker",
            props({ name: heartbeatName, period: 300, grace: 300 }),
          );
          return { alone };
        }),
      );
      expect(alone.id).toEqual(heartbeat.id);
      const cleared = yield* getHeartbeat(heartbeat.id);
      // FIXME(spec): the live API ignores `heartbeat_group_id: null` (and `""`) on update: the
      // heartbeat stays in its group (verified 2026-12-01 against a test team), and the mock
      // does the same. Asserting the real behavior makes a fix on Better Stack's side show up here.
      expect(cleared?.heartbeatGroupId).toEqual(group.id);
      expect(cleared?.escalationPolicyId).toBeNull();
      expect(cleared?.maintenanceFrom).toBeNull();
      // maintenanceDays keep their last value when removed from the config.
      expect(cleared?.maintenanceDays).toEqual(["sat", "sun"]);
      yield* stack.destroy();
      expect(yield* getHeartbeat(heartbeat.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "the documented examples deploy (offline: they alert people)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { backup, workers, policy, worker } = yield* stack.deploy(
        Effect.gen(function* () {
          const backup = yield* BetterStack.Incidents.Heartbeat("backup", {
            name: "Nightly database backup",
            period: 86400,
            grace: 7200,
            email: true,
            push: true,
          });
          const workers = yield* BetterStack.Incidents.HeartbeatGroup("workers", {
            name: "Workers",
          });
          const policy = yield* BetterStack.Incidents.EscalationPolicy("workers-on-call", {
            name: "Workers on-call",
            steps: [
              { type: "escalation", waitBefore: 0, stepMembers: [{ type: "current_on_call" }] },
            ],
          });
          const worker = yield* BetterStack.Incidents.Heartbeat("queue-worker", {
            name: "Queue worker",
            period: 300,
            grace: 300,
            heartbeatGroupId: workers.id,
            escalationPolicyId: policy.id,
            maintenanceDays: ["sat", "sun"],
            maintenanceFrom: "00:00:00",
            maintenanceTo: "06:00:00",
            maintenanceTimezone: "London",
          });
          return { backup, workers, policy, worker };
        }),
      );
      expect(Redacted.isRedacted(backup.url)).toEqual(true);
      expect(worker.heartbeatGroupId).toEqual(workers.id);
      expect(worker.escalationPolicyId).toEqual(policy.id);
      expect(worker.maintenanceDays).toEqual(["sat", "sun"]);
      yield* stack.destroy();
    }),
  offline,
);

run(
  "a heartbeat this stack doesn't manage is looked up, referenced and left alone",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const outside = yield* sdk(
        Incidents.createHeartbeat({
          name: name("heartbeat-lookup"),
          period: 86400,
          grace: 7200,
          ...quiet,
        }),
      );
      const entry = yield* stack.deploy(
        Effect.gen(function* () {
          const existing = BetterStack.Incidents.Heartbeat.lookup({ id: outside.id });
          return yield* BetterStack.Incidents.Metadata("Owner", {
            ownerType: "Heartbeat",
            ownerId: existing.id,
            key: "Owner",
            values: [{ type: "String", value: "Platform team" }],
          });
        }),
      );
      expect(entry.ownerId).toEqual(outside.id);
      yield* stack.destroy();
      // Destroy removed the managed entry but never the looked-up heartbeat.
      expect((yield* getHeartbeat(outside.id))?.id).toEqual(outside.id);
      yield* sdk(Incidents.deleteHeartbeat({ id: outside.id }));
    }),
  options,
);
