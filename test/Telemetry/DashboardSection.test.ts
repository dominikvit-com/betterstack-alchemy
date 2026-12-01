import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });

const options = {
  tags: ["provider:betterstack:telemetry", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
};
const run = test.provider.skipIf(!enabled.telemetry);

/** The live section, or `undefined` once it (or its dashboard) is gone. */
const getSection = (dashboardId: string, id: string) =>
  sdk(Telemetry.getDashboardSection({ dashboardId, id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** A dashboard and one section on it. */
const stackWith = (
  tag: string,
  section: Omit<BetterStack.Telemetry.DashboardSectionProps, "dashboardId">,
  dashboard = "Dashboard",
) =>
  Effect.gen(function* () {
    const first = yield* BetterStack.Telemetry.Dashboard("Dashboard", {
      name: name(`dashboard-for-sections-${tag}`),
    });
    const second = yield* BetterStack.Telemetry.Dashboard("Other", {
      name: name(`dashboard-for-sections-${tag}-other`),
    });
    const target = dashboard === "Dashboard" ? first : second;
    return yield* BetterStack.Telemetry.DashboardSection("Errors", {
      dashboardId: target.id,
      ...section,
    });
  });

run(
  "create, no-op, update, replace, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create (the JSDoc example)
      const created = yield* stack.deploy(stackWith("main", { name: "Errors", y: 10 }));
      expect(created.id).toEqual(expect.any(String));
      expect(created.dashboardId).toEqual(expect.any(String));
      expect(created.name).toEqual("Errors");
      const live = yield* getSection(created.dashboardId, created.id);
      expect(live?.name).toEqual("Errors");

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(stackWith("main", { name: "Errors", y: 10 }));
      expect(writes()).toEqual(before);

      // Update in place
      const updated = yield* stack.deploy(
        stackWith("main", { name: "Errors and warnings", y: 10, collapsed: true }),
      );
      expect(updated.id).toEqual(created.id);
      const after = yield* getSection(created.dashboardId, created.id);
      expect(after?.name).toEqual("Errors and warnings");
      expect(after?.collapsed).toEqual(true);

      // list (every dashboard's sections) and lookup
      const provider = yield* Provider.findProvider(BetterStack.Telemetry.DashboardSection);
      const listed = yield* provider.list();
      expect(listed.find((s) => s.id === created.id)?.dashboardId).toEqual(created.dashboardId);
      const found = yield* provider.lookup!({ dashboardId: created.dashboardId, id: created.id });
      expect(found?.name).toEqual("Errors and warnings");
      expect(found?.dashboardId).toEqual(created.dashboardId);

      // Replace: another dashboard
      const moved = yield* stack.deploy(
        stackWith("main", { name: "Errors and warnings", y: 10, collapsed: true }, "Other"),
      );
      expect(moved.dashboardId).not.toEqual(created.dashboardId);
      expect(yield* getSection(created.dashboardId, created.id)).toBeUndefined();
      expect((yield* getSection(moved.dashboardId, moved.id))?.name).toEqual("Errors and warnings");

      // Delete
      yield* stack.destroy();
      expect(yield* getSection(moved.dashboardId, moved.id)).toBeUndefined();
    }),
  options,
);

run(
  "a section deleted out of band is created again; removing explanation clears it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        stackWith("oob", { name: "Jobs", collapsed: true, explanation: "Background jobs" }),
      );
      yield* sdk(
        Telemetry.deleteDashboardSection({ dashboardId: first.dashboardId, id: first.id }),
      );
      const again = yield* stack.deploy(stackWith("oob", { name: "Jobs", collapsed: false }));
      expect(again.id).not.toEqual(first.id);
      const live = yield* getSection(again.dashboardId, again.id);
      expect(live?.collapsed).toEqual(false);

      yield* stack.deploy(stackWith("oob", { name: "Jobs", explanation: "Background jobs" }));
      expect((yield* getSection(again.dashboardId, again.id))?.explanation).toEqual(
        "Background jobs",
      );
      yield* stack.deploy(stackWith("oob", { name: "Jobs" }));
      expect((yield* getSection(again.dashboardId, again.id))?.explanation ?? null).toBeNull();
      yield* stack.destroy();
    }),
  options,
);

run(
  "a section on a missing dashboard fails with a typed NotFound",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Telemetry.DashboardSection("Orphan", { dashboardId: "1", name: "Orphan" }),
        ),
      );
      expect(error._tag).toEqual("NotFound");
      yield* stack.destroy();
    }),
  options,
);
