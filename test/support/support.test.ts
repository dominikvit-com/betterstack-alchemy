/**
 * The test support module: mode and gates, names, the SDK wired to the
 * mock, and per-file isolation of the mock's accounts.
 */
import { expect, it } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import { enabled, mock, mode, name, sdk } from "./index.ts";

const options = { tags: ["unit", "provider:betterstack:support"], timeout: 30_000 };

it.live.skipIf(mode !== "offline")(
  "offline: every suite is enabled, and sdk() talks to this file's mock account",
  () =>
    Effect.gen(function* () {
      expect(Object.values(enabled).every(Boolean)).toEqual(true);
      mock.reset();
      const group = yield* sdk(Incidents.createMonitorGroup({ name: name("support-group") }));
      expect(mock.get("incidents", "monitor_group", group.id)?.attributes.name).toEqual(
        name("support-group"),
      );
      // Catalog names resolve to the same store.
      expect(mock.get("incidents", "Incidents.MonitorGroup", group.id)?.id).toEqual(group.id);
      expect(mock.requests({ writes: true }).map((r) => r.operationId)).toEqual([
        "create_monitor_group",
      ]);

      // Another account (another test file) sees none of it, and vice versa.
      // (Imported here: in live mode nothing under test/mock is loaded.)
      const { freshTenant } = yield* Effect.promise(() => import("../mock/harness.ts"));
      const other = freshTenant("support-other");
      expect(other.tenant.get("incidents", "monitor_group", group.id)).toBeUndefined();
      const theirs = yield* other.run(Incidents.createMonitorGroup({ name: "theirs" }));
      const mine = yield* sdk(Incidents.listMonitorGroup({}));
      expect(mine.data.map((g) => g.id)).toEqual([group.id]);
      expect(mock.get("incidents", "monitor_group", theirs.id)?.attributes.name).not.toEqual(
        "theirs",
      );

      mock.remove("incidents", "monitor_group", group.id);
      const [gone] = yield* Effect.flip(sdk(Incidents.getMonitorGroup({ id: group.id }))).pipe(
        Effect.map((e) => [e]),
      );
      expect((gone as { _tag: string })._tag).toEqual("NotFound");
    }),
  options,
);

it("name() is deterministic, lowercase and slug-safe", () => {
  const n = name("Monitor HTTP_check");
  expect(n).toEqual(name("Monitor HTTP_check"));
  expect(/^alchemy-test-[a-z0-9-]+-monitor-http-check$/.test(n)).toEqual(true);
  expect(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(n)).toEqual(true);
});
