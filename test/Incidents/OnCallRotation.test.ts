/**
 * OnCallRotation is offline-only: a rotation's `users` are real responders,
 * and putting a person in a rotation makes them reachable (and Better Stack
 * notifies people about their shifts). Live tests never create one.
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import { isolated, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const offline = { tags: ["provider:betterstack:incidents", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(mode !== "offline");

/** The schedule's rotation, or `undefined` when it has none. */
const getRotation = (scheduleId: string) =>
  sdk(Incidents.getOnCallRotation({ id: scheduleId })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen. */
const writes = () => mock.requests().filter((r) => r.method !== "GET");

const weekly = {
  users: ["alice@example.com", "bob@example.com"],
  rotationLength: 1,
  rotationInterval: "week",
  startRotationsAt: "2030-01-07T09:00:00Z",
};

run(
  "create, no-op, update (a replacing POST), list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const deployRotation = (overrides: Partial<BetterStack.Incidents.OnCallRotationProps> = {}) =>
        stack.deploy(
          Effect.gen(function* () {
            const schedule = yield* BetterStack.Incidents.OnCallSchedule("Primary", {
              name: name("on-call-rotation-schedule"),
            });
            return yield* BetterStack.Incidents.OnCallRotation("Rotation", {
              scheduleId: schedule.id,
              ...weekly,
              ...overrides,
            });
          }),
        );

      // Create: a POST at the schedule's address; the rotation's id is the schedule's.
      const created = yield* deployRotation();
      expect(created.scheduleId).toEqual(expect.any(String));
      expect(created.users).toEqual(["alice@example.com", "bob@example.com"]);
      expect(created.rotationInterval).toEqual("week");
      expect((yield* getRotation(created.scheduleId))?.rotationLength).toEqual(1);
      const rotationPosts = () =>
        writes().filter((r) =>
          r.path.endsWith(`/on-call-schedules/${created.scheduleId}/rotation`),
        );
      expect(rotationPosts().map((r) => r.method)).toEqual(["POST"]);

      // No-op redeploy: no write reaches the API
      const before = writes().length;
      yield* deployRotation();
      expect(writes().length).toEqual(before);

      // Update: the same replacing POST, with the whole rotation
      const updated = yield* deployRotation({
        users: ["bob@example.com", "alice@example.com"],
        rotationLength: 2,
        workingHours: [{ day: "monday", startTime: "09:00", endTime: "17:00" }],
        timezone: "Europe/Prague",
      });
      expect(updated.scheduleId).toEqual(created.scheduleId);
      expect(rotationPosts().map((r) => r.method)).toEqual(["POST", "POST"]);
      expect(rotationPosts().at(-1)?.body).toEqual({
        users: ["bob@example.com", "alice@example.com"],
        rotation_length: 2,
        rotation_interval: "week",
        start_rotations_at: "2030-01-07T09:00:00Z",
        timezone: "Europe/Prague",
        working_hours: [{ day: "monday", start_time: "09:00", end_time: "17:00" }],
      });
      const live = yield* getRotation(created.scheduleId);
      expect(live?.rotationLength).toEqual(2);
      expect(live?.users).toEqual(["bob@example.com", "alice@example.com"]);

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Incidents.OnCallRotation);
      expect((yield* provider.list()).map((rotation) => rotation.scheduleId)).toContain(
        created.scheduleId,
      );
      expect((yield* provider.lookup!({ scheduleId: created.scheduleId }))?.rotationLength).toEqual(
        2,
      );

      // Delete
      yield* stack.destroy();
      expect(yield* getRotation(created.scheduleId)).toBeUndefined();
    }),
  offline,
);

run(
  "write-only applyFrom is compared against the previous props, never the live rotation",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const deployRotation = (applyFrom: string) =>
        stack.deploy(
          Effect.gen(function* () {
            const schedule = yield* BetterStack.Incidents.OnCallSchedule("Primary", {
              name: name("on-call-rotation-apply"),
            });
            return yield* BetterStack.Incidents.OnCallRotation("Rotation", {
              scheduleId: schedule.id,
              ...weekly,
              applyFrom,
              applyFromTimezone: "UTC",
            });
          }),
        );
      const created = yield* deployRotation("2030-02-01");
      expect(created.applyFrom).toEqual("2030-02-01");
      const before = writes().length;
      yield* deployRotation("2030-02-01");
      expect(writes().length).toEqual(before);
      yield* deployRotation("2030-03-01");
      const last = writes().at(-1)!;
      expect(last.method).toEqual("POST");
      expect((last.body as Record<string, unknown>).apply_from).toEqual("2030-03-01");
      yield* stack.destroy();
    }),
  offline,
);

run(
  "moving the rotation to another schedule replaces it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const deployOn = (which: "First" | "Second") =>
        stack.deploy(
          Effect.gen(function* () {
            const first = yield* BetterStack.Incidents.OnCallSchedule("First", {
              name: name("on-call-rotation-first"),
            });
            const second = yield* BetterStack.Incidents.OnCallSchedule("Second", {
              name: name("on-call-rotation-second"),
            });
            const rotation = yield* BetterStack.Incidents.OnCallRotation("Rotation", {
              scheduleId: which === "First" ? first.id : second.id,
              ...weekly,
            });
            return { first, second, rotation };
          }),
        );
      const one = yield* deployOn("First");
      expect(one.rotation.scheduleId).toEqual(one.first.id);
      const two = yield* deployOn("Second");
      expect(two.rotation.scheduleId).toEqual(one.second.id);
      expect(yield* getRotation(one.first.id)).toBeUndefined();
      expect((yield* getRotation(one.second.id))?.users).toEqual(weekly.users);
      yield* stack.destroy();
    }),
  offline,
);

run(
  "moving the rotation to a schedule created in the same deploy leaves the old schedule empty",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        Effect.gen(function* () {
          const first = yield* BetterStack.Incidents.OnCallSchedule("First", {
            name: name("on-call-rotation-new-first"),
          });
          const rotation = yield* BetterStack.Incidents.OnCallRotation("Rotation", {
            scheduleId: first.id,
            ...weekly,
          });
          return { first, rotation };
        }),
      );
      // The second schedule doesn't exist at plan time, so `scheduleId` is unresolved then.
      const second = yield* stack.deploy(
        Effect.gen(function* () {
          yield* BetterStack.Incidents.OnCallSchedule("First", {
            name: name("on-call-rotation-new-first"),
          });
          const second = yield* BetterStack.Incidents.OnCallSchedule("Second", {
            name: name("on-call-rotation-new-second"),
          });
          const rotation = yield* BetterStack.Incidents.OnCallRotation("Rotation", {
            scheduleId: second.id,
            ...weekly,
          });
          return { second, rotation };
        }),
      );
      expect(second.rotation.scheduleId).toEqual(second.second.id);
      expect(yield* getRotation(first.first.id)).toBeUndefined();
      expect((yield* getRotation(second.second.id))?.users).toEqual(weekly.users);
      yield* stack.destroy();
      expect(yield* getRotation(second.second.id)).toBeUndefined();
    }),
  offline,
);

run(
  "a rotation removed out of band is posted again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const deployRotation = (rotationLength: number) =>
        stack.deploy(
          Effect.gen(function* () {
            const schedule = yield* BetterStack.Incidents.OnCallSchedule("Primary", {
              name: name("on-call-rotation-oob"),
            });
            return yield* BetterStack.Incidents.OnCallRotation("Rotation", {
              scheduleId: schedule.id,
              ...weekly,
              rotationLength,
            });
          }),
        );
      const first = yield* deployRotation(1);
      yield* sdk(Incidents.deleteOnCallRotation({ id: first.scheduleId }));
      expect(yield* getRotation(first.scheduleId)).toBeUndefined();
      yield* deployRotation(3);
      expect((yield* getRotation(first.scheduleId))?.rotationLength).toEqual(3);
      yield* stack.destroy();
      expect(yield* getRotation(first.scheduleId)).toBeUndefined();
    }),
  offline,
);

adopting.test.provider.skipIf(mode !== "offline")(
  "a schedule's existing rotation is adopted with --adopt and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const schedule = yield* sdk(
        Incidents.createOnCallSchedule({ name: name("on-call-rotation-adopt") }),
      );
      yield* sdk(Incidents.createOnCallRotation({ id: schedule.id, ...weekly }));
      const before = writes().length;
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.OnCallRotation("Rotation", {
          scheduleId: schedule.id,
          ...weekly,
          rotationLength: 2,
        }),
      );
      expect(adopted.scheduleId).toEqual(schedule.id);
      expect(writes().length).toEqual(before + 1);
      expect((yield* getRotation(schedule.id))?.rotationLength).toEqual(2);
      yield* stack.destroy();
      expect(yield* getRotation(schedule.id)).toBeUndefined();
      yield* sdk(Incidents.deleteOnCallSchedule({ id: schedule.id }));
    }),
  offline,
);

run(
  "an unknown rotation interval fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          Effect.gen(function* () {
            const schedule = yield* BetterStack.Incidents.OnCallSchedule("Primary", {
              name: name("on-call-rotation-bad"),
            });
            return yield* BetterStack.Incidents.OnCallRotation("Rotation", {
              scheduleId: schedule.id,
              ...weekly,
              rotationInterval: "fortnight",
            });
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  offline,
);

run(
  "the documented business-hours example deploys",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const rotation = yield* stack.deploy(
        Effect.gen(function* () {
          const schedule = yield* BetterStack.Incidents.OnCallSchedule("support", {
            name: "Support on-call",
          });
          return yield* BetterStack.Incidents.OnCallRotation("support-rotation", {
            scheduleId: schedule.id,
            users: ["carol@example.com", "dave@example.com"],
            rotationLength: 1,
            rotationInterval: "day",
            startRotationsAt: "2030-01-07T09:00:00Z",
            timezone: "Europe/Prague",
            workingHours: [
              { day: "monday", startTime: "09:00", endTime: "17:00" },
              { day: "tuesday", startTime: "09:00", endTime: "17:00" },
              { day: "wednesday", startTime: "09:00", endTime: "17:00" },
              { day: "thursday", startTime: "09:00", endTime: "17:00" },
              { day: "friday", startTime: "09:00", endTime: "17:00" },
            ],
          });
        }),
      );
      expect(rotation.workingHours?.length).toEqual(5);
      expect(rotation.timezone).toEqual("Europe/Prague");
      yield* stack.destroy();
    }),
  offline,
);

const busy = isolated("busy");
busy.test.provider.skipIf(mode !== "offline")(
  "a 409 'another change is in progress' is retried for the POST and the DELETE",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The documented 409: "Another change to this on-call schedule is in progress. Try again
      // in a moment." Twice for each write.
      busy.mock.failNext({ operationId: "create_on_call_rotation" }, { status: 409, times: 2 });
      busy.mock.failNext({ operationId: "delete_on_call_rotation" }, { status: 409, times: 2 });
      const created = yield* stack.deploy(
        Effect.gen(function* () {
          const schedule = yield* BetterStack.Incidents.OnCallSchedule("Primary", {
            name: name("on-call-rotation-busy"),
          });
          return yield* BetterStack.Incidents.OnCallRotation("Rotation", {
            scheduleId: schedule.id,
            ...weekly,
          });
        }),
      );
      expect(created.users).toEqual(["alice@example.com", "bob@example.com"]);
      yield* stack.destroy();
      const statuses = (operationId: string) =>
        busy.mock.requests({ operationId }).map((r) => r.status);
      expect(statuses("create_on_call_rotation").slice(0, 2)).toEqual([409, 409]);
      expect(statuses("create_on_call_rotation")).toHaveLength(3);
      expect(statuses("delete_on_call_rotation").slice(0, 2)).toEqual([409, 409]);
      expect(statuses("delete_on_call_rotation").at(-1)).toBeLessThan(300);
    }),
  offline,
);
