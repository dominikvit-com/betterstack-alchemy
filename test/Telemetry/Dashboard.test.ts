import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = {
  tags: ["provider:betterstack:telemetry", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
};
const offlineOptions = { tags: ["provider:betterstack:telemetry", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(!enabled.telemetry);
const offline = test.provider.skipIf(mode !== "offline");

/** The live dashboard, or `undefined` once it is gone. */
const getDashboard = (id: string) =>
  sdk(Telemetry.getDashboard({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const dashboardName = name("dashboard");
      const props = {
        name: dashboardName,
        dateRangeFrom: "now-6h",
        dateRangeTo: "now",
        refreshInterval: 60,
      };

      // Create
      const created = yield* stack.deploy(BetterStack.Telemetry.Dashboard("App", props));
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(dashboardName);
      expect(created.dateRangeFrom).toEqual("now-6h");
      expect(created.refreshInterval).toEqual(60);
      expect((yield* getDashboard(created.id))?.name).toEqual(dashboardName);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(BetterStack.Telemetry.Dashboard("App", props));
      expect(writes()).toEqual(before);

      // Update in place
      const updated = yield* stack.deploy(
        BetterStack.Telemetry.Dashboard("App", {
          ...props,
          name: `${dashboardName}-renamed`,
          refreshInterval: 300,
        }),
      );
      expect(updated.id).toEqual(created.id);
      const live = yield* getDashboard(created.id);
      expect(live?.name).toEqual(`${dashboardName}-renamed`);
      expect(live?.refreshInterval).toEqual(300);

      // list (tolerates dashboards this test did not create) and lookup
      const provider = yield* Provider.findProvider(BetterStack.Telemetry.Dashboard);
      expect((yield* provider.list()).map((dashboard) => dashboard.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.refreshInterval).toEqual(300);

      // Delete
      yield* stack.destroy();
      expect(yield* getDashboard(created.id)).toBeUndefined();
    }),
  options,
);

run(
  "variables are synced against the previous deploy, not the built-ins the API adds",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = (defaultValues: string[]) => ({
        name: name("dashboard-variables"),
        variables: [{ name: "env", variableType: "select_value", defaultValues }],
      });
      const created = yield* stack.deploy(
        BetterStack.Telemetry.Dashboard("ByEnv", props(["production", "staging"])),
      );
      const env = (yield* getDashboard(created.id))?.variables?.find((v) => v.name === "env");
      expect(env?.defaultValues).toEqual(["production", "staging"]);

      const before = writes();
      yield* stack.deploy(
        BetterStack.Telemetry.Dashboard("ByEnv", props(["production", "staging"])),
      );
      expect(writes()).toEqual(before);

      yield* stack.deploy(BetterStack.Telemetry.Dashboard("ByEnv", props(["production"])));
      const changed = (yield* getDashboard(created.id))?.variables?.find((v) => v.name === "env");
      expect(changed?.defaultValues).toEqual(["production"]);
      yield* stack.destroy();
      expect(yield* getDashboard(created.id)).toBeUndefined();
    }),
  options,
);

run(
  "a dashboard joins a group through dashboardGroupId and leaves it with null",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The DashboardGroup JSDoc example.
      const { production, checkout } = yield* stack.deploy(
        Effect.gen(function* () {
          const production = yield* BetterStack.Telemetry.DashboardGroup("production", {
            name: name("dashboard-group-for-dashboard"),
          });
          const checkout = yield* BetterStack.Telemetry.Dashboard("checkout", {
            name: name("dashboard-grouped"),
            dashboardGroupId: production.id,
          });
          return { production, checkout };
        }),
      );
      expect(checkout.dashboardGroupId).toEqual(production.id);
      const alone = yield* stack.deploy(
        Effect.gen(function* () {
          yield* BetterStack.Telemetry.DashboardGroup("production", {
            name: name("dashboard-group-for-dashboard"),
          });
          return yield* BetterStack.Telemetry.Dashboard("checkout", {
            name: name("dashboard-grouped"),
          });
        }),
      );
      expect(alone.id).toEqual(checkout.id);
      expect((yield* getDashboard(checkout.id))?.dashboardGroupId ?? null).toBeNull();
      yield* stack.destroy();
    }),
  options,
);

run(
  "a dashboard deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const dashboardName = name("dashboard-oob");
      const first = yield* stack.deploy(
        BetterStack.Telemetry.Dashboard("Oob", { name: dashboardName }),
      );
      yield* sdk(Telemetry.deleteDashboard({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Telemetry.Dashboard("Oob", { name: dashboardName, refreshInterval: 300 }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getDashboard(again.id))?.refreshInterval).toEqual(300);
      yield* stack.destroy();
      expect(yield* getDashboard(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.telemetry)(
  "a dashboard built in the web app is adopted by its name",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const dashboardName = name("dashboard-adopt");
      const outside = yield* sdk(Telemetry.createDashboard({ name: dashboardName }));
      const adopted = yield* stack.deploy(
        BetterStack.Telemetry.Dashboard("Adopted", { name: dashboardName, refreshInterval: 300 }),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getDashboard(outside.id))?.refreshInterval).toEqual(300);
      yield* stack.destroy();
      expect(yield* getDashboard(outside.id)).toBeUndefined();
    }),
  options,
);

run(
  "a missing dashboard group fails with a typed error",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      if (mode === "offline") {
        // The spec can't express that the group must exist: steer the mock.
        mock.failNext({ operationId: "create_dashboard" }, { status: 422 });
      }
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Telemetry.Dashboard("Bad", {
            name: name("dashboard-bad"),
            dashboardGroupId: "1",
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

offline(
  "changing a create-only template replaces the dashboard; changing teamId too",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Telemetry.Dashboard("Templated", { templateId: "101" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Telemetry.Dashboard("Templated", { templateId: "102" }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(yield* getDashboard(first.id)).toBeUndefined();

      const third = yield* stack.deploy(
        BetterStack.Telemetry.Dashboard("Templated", { templateId: "102", teamId: "t1002" }),
      );
      expect(third.id).not.toEqual(second.id);
      expect(third.teamId).toEqual("t1002");
      yield* stack.destroy();
    }),
  offlineOptions,
);

offline(
  "variables match the live ones by name, ignoring the built-ins: an unrelated update never re-sends them",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const dashboardName = name("dashboard-builtins");
      const variables = [
        { name: "env", variableType: "select_value", defaultValues: ["production"] },
      ];
      const created = yield* stack.deploy(
        BetterStack.Telemetry.Dashboard("Builtins", { name: dashboardName, variables }),
      );
      // The API answers its built-in variables too, ahead of the declared ones.
      const live = mock.get("telemetry", "dashboard", created.id)!.attributes;
      mock.update("telemetry", "dashboard", created.id, {
        variables: [
          { name: "time", variable_type: "datetime" },
          { name: "source", variable_type: "source", values: [] },
          ...((live.variables as unknown[]) ?? []),
        ],
      });
      const mark = mock.mark();
      // A rename reconciles the dashboard: the variables are already in place.
      yield* stack.deploy(
        BetterStack.Telemetry.Dashboard("Builtins", { name: `${dashboardName}-2`, variables }),
      );
      const sent = mock
        .requests({ since: mark, operationId: "update_dashboard" })
        .map((r) => r.body as Record<string, unknown>);
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.some((body) => "variables" in body)).toEqual(false);

      // A changed default is still sent.
      const mark2 = mock.mark();
      yield* stack.deploy(
        BetterStack.Telemetry.Dashboard("Builtins", {
          name: `${dashboardName}-2`,
          variables: [{ ...variables[0]!, defaultValues: ["staging"] }],
        }),
      );
      expect(
        mock
          .requests({ since: mark2, operationId: "update_dashboard" })
          .some((r) => "variables" in (r.body as Record<string, unknown>)),
      ).toEqual(true);
      yield* stack.destroy();
    }),
  offlineOptions,
);
