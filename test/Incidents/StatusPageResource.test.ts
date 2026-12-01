import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });

const options = {
  tags: ["provider:betterstack:incidents", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
};
const offline = { tags: ["provider:betterstack:incidents", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(!enabled.incidents);

/** The live status page resource, or `undefined` once it is gone. */
const getItem = (statusPageId: string, id: string) =>
  sdk(Incidents.getStatusPageResource({ statusPageId, id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

interface Layout {
  readonly page?: "A" | "B";
  readonly section?: "First" | "Second" | "None";
  readonly item?: Partial<BetterStack.Incidents.StatusPageResourceProps>;
}

/**
 * A live-safe page (unpublished, no subscribers) with two sections, a paused
 * heartbeat with every channel off, and the heartbeat shown on the page.
 */
const layout = (suffix: string, { page = "A", section = "First", item = {} }: Layout = {}) =>
  Effect.gen(function* () {
    const heartbeat = yield* BetterStack.Incidents.Heartbeat("Backup", {
      name: name(`status-page-resource-${suffix}-hb`),
      period: 86400,
      grace: 7200,
      paused: true,
      call: false,
      sms: false,
      email: false,
      push: false,
      criticalAlert: false,
    });
    const statusPage = (id: "A" | "B") =>
      BetterStack.Incidents.StatusPage(`Page${id}`, {
        companyName: "Alchemy test",
        subdomain: name(`status-page-resource-${suffix}-${id.toLowerCase()}`),
        timezone: "UTC",
        published: false,
        subscribable: false,
      });
    const a = yield* statusPage("A");
    // Page B is created in the deploy that moves everything to it.
    const b = page === "B" ? yield* statusPage("B") : undefined;
    const host = page === "A" ? a : b!;
    const first = yield* BetterStack.Incidents.StatusPageSection("First", {
      statusPageId: host.id,
      name: "Jobs",
      position: 0,
    });
    const second = yield* BetterStack.Incidents.StatusPageSection("Second", {
      statusPageId: host.id,
      name: "More jobs",
      position: 1,
    });
    const shown = yield* BetterStack.Incidents.StatusPageResource("Item", {
      statusPageId: host.id,
      ...(section === "None"
        ? {}
        : { statusPageSectionId: section === "First" ? first.id : second.id }),
      resourceType: "Heartbeat",
      resourceId: heartbeat.id,
      publicName: "Nightly backup",
      ...item,
    });
    return { heartbeat, a, b, first, second, item: shown };
  });

run(
  "create, no-op, update, move between sections, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create
      const {
        heartbeat,
        a,
        first,
        second,
        item: created,
      } = yield* stack.deploy(layout("main", { item: { widgetType: "history" } }));
      expect(created.id).toEqual(expect.any(String));
      expect(created.statusPageId).toEqual(a.id);
      expect(created.statusPageSectionId).toEqual(first.id);
      expect(created.resourceType).toEqual("Heartbeat");
      expect(created.resourceId).toEqual(heartbeat.id);
      expect((yield* getItem(a.id, created.id))?.publicName).toEqual("Nightly backup");

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(layout("main", { item: { widgetType: "history" } }));
      expect(writes()).toEqual(before);

      // Update in place
      const { item: updated } = yield* stack.deploy(
        layout("main", {
          item: { widgetType: "plain", publicName: "Backups", explanation: "Nightly at 02:00" },
        }),
      );
      expect(updated.id).toEqual(created.id);
      const live = yield* getItem(a.id, created.id);
      expect(live?.publicName).toEqual("Backups");
      expect(live?.widgetType).toEqual("plain");
      expect(live?.explanation).toEqual("Nightly at 02:00");

      // Move to the other section in place
      const { item: moved } = yield* stack.deploy(
        layout("main", {
          section: "Second",
          item: { widgetType: "plain", publicName: "Backups", explanation: "Nightly at 02:00" },
        }),
      );
      expect(moved.id).toEqual(created.id);
      expect((yield* getItem(a.id, created.id))?.statusPageSectionId).toEqual(second.id);

      // list (per page) and lookup, both carrying the page
      const provider = yield* Provider.findProvider(BetterStack.Incidents.StatusPageResource);
      const listed = (yield* provider.list()).find((item) => item.id === created.id);
      expect(listed?.statusPageId).toEqual(a.id);
      const found = yield* provider.lookup!({ statusPageId: a.id, id: created.id });
      expect(found?.publicName).toEqual("Backups");

      // Delete: the heartbeat it showed is not affected until the stack deletes it too.
      yield* stack.destroy();
      expect(yield* getItem(a.id, created.id)).toBeUndefined();
    }),
  options,
);

run(
  "moving to a page (and a section) created in the same deploy replaces it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Page B and its sections are new in the second deploy: the item's `statusPageId` and
      // `statusPageSectionId` are unresolved when it is planned, and it is replaced.
      const one = yield* stack.deploy(layout("move", { page: "A", section: "First" }));
      const two = yield* stack.deploy(layout("move", { page: "B", section: "First" }));
      expect(two.item.id).not.toEqual(one.item.id);
      expect(two.item.statusPageId).toEqual(two.b!.id);
      expect(yield* getItem(one.a.id, one.item.id)).toBeUndefined();
      expect((yield* getItem(two.b!.id, two.item.id))?.resourceId).toEqual(two.heartbeat.id);
      expect((yield* getItem(two.b!.id, two.item.id))?.statusPageSectionId).toEqual(two.first.id);
      yield* stack.destroy();
    }),
  options,
);

run(
  "a resource deleted out of band is created again; the heartbeat stays",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(layout("oob"));
      yield* sdk(
        Incidents.deleteStatusPageResource({ statusPageId: first.a.id, id: first.item.id }),
      );
      expect((yield* sdk(Incidents.getHeartbeat({ id: first.heartbeat.id }))).id).toEqual(
        first.heartbeat.id,
      );
      const again = yield* stack.deploy(layout("oob", { item: { publicName: "Backups again" } }));
      expect(again.item.id).not.toEqual(first.item.id);
      expect((yield* getItem(first.a.id, again.item.id))?.publicName).toEqual("Backups again");
      yield* stack.destroy();
    }),
  options,
);

run(
  "an unknown resource type fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(layout("bad", { item: { resourceType: "NotAResourceType" } })),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "the documented examples deploy",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { page, apiItem, backupItem } = yield* stack.deploy(
        Effect.gen(function* () {
          const api = yield* BetterStack.Incidents.Monitor("api", {
            url: "https://api.acme.example.com/health",
            monitorType: "status",
          });
          const page = yield* BetterStack.Incidents.StatusPage("status", {
            companyName: "Acme Cloud",
            timezone: "UTC",
          });
          const section = yield* BetterStack.Incidents.StatusPageSection("api-section", {
            statusPageId: page.id,
            name: "API",
          });
          const apiItem = yield* BetterStack.Incidents.StatusPageResource("api-item", {
            statusPageId: page.id,
            statusPageSectionId: section.id,
            resourceType: "Monitor",
            resourceId: api.id,
            publicName: "Public API",
            explanation: "Requests to api.acme.example.com",
            widgetType: "response_times",
          });

          const backup = yield* BetterStack.Incidents.Heartbeat("backup", {
            name: "Nightly backup",
            period: 86400,
            grace: 3600,
          });
          const backupItem = yield* BetterStack.Incidents.StatusPageResource("backup-item", {
            statusPageId: page.id,
            resourceType: "Heartbeat",
            resourceId: backup.id,
            publicName: "Backups",
          });
          return { page, apiItem, backupItem };
        }),
      );
      expect(apiItem.widgetType).toEqual("response_times");
      expect(backupItem.statusPageId).toEqual(page.id);
      yield* stack.destroy();
    }),
  offline,
);
