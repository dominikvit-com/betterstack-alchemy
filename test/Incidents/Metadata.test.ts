import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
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

/** The live metadata entry, or `undefined` once it is gone. */
const getMetadata = (id: string) =>
  sdk(Incidents.getMetadata({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** A live-safe owner: a paused heartbeat with every channel off. */
const owner = (suffix: string) =>
  BetterStack.Incidents.Heartbeat(`Owner-${suffix}`, {
    name: name(`metadata-owner-${suffix}`),
    period: 86400,
    grace: 7200,
    paused: true,
    call: false,
    sms: false,
    email: false,
    push: false,
    criticalAlert: false,
  });

const text = (value: string) => [{ type: "String", value }];

/** The values as sent (the API answers `name: null` on a String value). */
const sent = (values: ReadonlyArray<{ type?: string; value?: string }> | undefined) =>
  values?.map(({ type, value }) => ({ type, value }));

run(
  "create, no-op, update, move, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const deploy = (props: { readonly value: string; readonly on: "a" | "b" }) =>
        stack.deploy(
          Effect.gen(function* () {
            const a = yield* owner("a");
            const b = yield* owner("b");
            const entry = yield* BetterStack.Incidents.Metadata("Owner", {
              ownerType: "Heartbeat",
              ownerId: props.on === "a" ? a.id : b.id,
              key: "Owner",
              values: text(props.value),
            });
            return { a, b, entry };
          }),
        );

      // Create
      const { a, b, entry: created } = yield* deploy({ value: "Platform team", on: "a" });
      expect(created.id).toEqual(expect.any(String));
      expect(created.ownerType).toEqual("Heartbeat");
      expect(created.ownerId).toEqual(a.id);
      expect(created.key).toEqual("Owner");
      expect(created.values).toEqual(text("Platform team"));
      expect("relationships" in created).toEqual(false);
      expect(sent((yield* getMetadata(created.id))?.values)).toEqual(text("Platform team"));

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* deploy({ value: "Platform team", on: "a" });
      expect(writes()).toEqual(before);

      // Update in place: new values
      const { entry: updated } = yield* deploy({ value: "Payments team", on: "a" });
      expect(updated.id).toEqual(created.id);
      expect(sent((yield* getMetadata(created.id))?.values)).toEqual(text("Payments team"));

      // Move the key to another owner: same entry
      const { entry: moved } = yield* deploy({ value: "Payments team", on: "b" });
      expect(moved.id).toEqual(created.id);
      expect((yield* getMetadata(created.id))?.ownerId).toEqual(b.id);

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Incidents.Metadata);
      expect((yield* provider.list()).map((m) => m.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.ownerId).toEqual(b.id);

      // Delete
      yield* stack.destroy();
      expect(yield* getMetadata(created.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "changing teamId replaces the entry; changing mode does nothing",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = {
        ownerType: "Monitor",
        ownerId: "12345",
        key: "Owner",
        values: text("Platform team"),
      };
      const first = yield* stack.deploy(
        BetterStack.Incidents.Metadata("Team", { ...props, teamId: "t1001", mode: "replace" }),
      );
      // `mode` only steers create: changing it neither replaces nor writes.
      const before = writes();
      const same = yield* stack.deploy(
        BetterStack.Incidents.Metadata("Team", { ...props, teamId: "t1001", mode: "merge" }),
      );
      expect(same.id).toEqual(first.id);
      expect(writes()).toEqual(before);

      const second = yield* stack.deploy(
        BetterStack.Incidents.Metadata("Team", { ...props, teamId: "t1002", mode: "merge" }),
      );
      expect(second.teamId).toEqual("t1002");
      const left = (team: string) =>
        mock
          .all("incidents", "metadata")
          .filter((record) => !record.deleted && record.attributes.team_id === team);
      expect(left("t1001")).toEqual([]);
      expect(left("t1002").map((record) => record.id)).toEqual([second.id]);
      yield* stack.destroy();
    }),
  offline,
);

run(
  "an entry deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const deploy = (value: string) =>
        stack.deploy(
          Effect.gen(function* () {
            const heartbeat = yield* owner("oob");
            return yield* BetterStack.Incidents.Metadata("Oob", {
              ownerType: "Heartbeat",
              ownerId: heartbeat.id,
              key: "Runbook",
              values: text(value),
            });
          }),
        );
      const first = yield* deploy("v1");
      yield* sdk(Incidents.deleteMetadata({ id: first.id }));
      const again = yield* deploy("v2");
      expect(again.id).not.toEqual(first.id);
      expect(sent((yield* getMetadata(again.id))?.values)).toEqual(text("v2"));
      yield* stack.destroy();
      expect(yield* getMetadata(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.incidents)(
  "an existing entry with the same owner and key is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The owner is created in the stack first, the entry out of band, then the entry is adopted.
      const heartbeat = yield* stack.deploy(owner("adopt"));
      const outside = yield* sdk(
        Incidents.createMetadata({
          ownerType: "Heartbeat",
          ownerId: heartbeat.id,
          key: "Tier",
          values: text("bronze"),
        }),
      );
      const adopted = yield* stack.deploy(
        Effect.gen(function* () {
          const hb = yield* owner("adopt");
          return yield* BetterStack.Incidents.Metadata("Adopt", {
            ownerType: "Heartbeat",
            ownerId: hb.id,
            key: "Tier",
            values: text("gold"),
          });
        }),
      );
      expect(adopted.id).toEqual(outside.id);
      expect(sent((yield* getMetadata(outside.id))?.values)).toEqual(text("gold"));
      yield* stack.destroy();
      expect(yield* getMetadata(outside.id)).toBeUndefined();
    }),
  options,
);

run(
  "missing values fail with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          Effect.gen(function* () {
            const heartbeat = yield* owner("bad");
            return yield* BetterStack.Incidents.Metadata("Bad", {
              ownerType: "Heartbeat",
              ownerId: heartbeat.id,
              key: "Owner",
              // Deliberately missing: the API requires values on create.
              values: undefined as unknown as [],
            });
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

run(
  "a value references a monitor by id",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { monitor, entry } = yield* stack.deploy(
        Effect.gen(function* () {
          // Live-safe: a paused monitor with every channel off.
          const monitor = yield* BetterStack.Incidents.Monitor("Checkout", {
            url: "https://example.com/checkout",
            monitorType: "status",
            pronounceableName: name("metadata-ref-monitor"),
            paused: true,
            call: false,
            sms: false,
            email: false,
            push: false,
            criticalAlert: false,
          });
          const job = yield* owner("ref");
          const entry = yield* BetterStack.Incidents.Metadata("Schedule", {
            ownerType: "Heartbeat",
            ownerId: job.id,
            key: "Depends on",
            values: [{ type: "Monitor", itemId: monitor.id }],
          });
          return { monitor, entry };
        }),
      );
      const live = yield* getMetadata(entry.id);
      expect(live?.values?.[0]?.type).toEqual("Monitor");
      expect(live?.values?.[0]?.itemId).toEqual(monitor.id);
      yield* stack.destroy();
      expect(yield* getMetadata(entry.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "the documented examples deploy (offline: the policy pages people)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { owner: ownerEntry, reference } = yield* stack.deploy(
        Effect.gen(function* () {
          const site = yield* BetterStack.Incidents.Monitor("site", {
            url: "https://example.com",
            monitorType: "status",
          });
          const ownerEntry = yield* BetterStack.Incidents.Metadata("site-owner", {
            ownerType: "Monitor",
            ownerId: site.id,
            key: "Owner",
            values: [{ type: "String", value: "Platform team" }],
          });
          const policy = yield* BetterStack.Incidents.EscalationPolicy("payments", {
            name: "Payments on-call",
            steps: [
              { type: "escalation", waitBefore: 0, stepMembers: [{ type: "current_on_call" }] },
            ],
          });
          const job = yield* BetterStack.Incidents.Heartbeat("settlement", {
            name: "Settlement job",
            period: 3600,
            grace: 600,
          });
          const reference = yield* BetterStack.Incidents.Metadata("settlement-policy", {
            ownerType: "Heartbeat",
            ownerId: job.id,
            key: "Escalation policy",
            values: [{ type: "EscalationPolicy", itemId: policy.id }],
          });
          return { owner: ownerEntry, reference };
        }),
      );
      expect(ownerEntry.ownerType).toEqual("Monitor");
      expect(reference.ownerType).toEqual("Heartbeat");
      yield* stack.destroy();
    }),
  offline,
);
