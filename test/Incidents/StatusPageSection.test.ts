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

/** The live section, or `undefined` once it is gone. */
const getSection = (statusPageId: string, id: string) =>
  sdk(Incidents.getStatusPageSection({ statusPageId, id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** A live-safe page (unpublished, no subscribers) and one section on it. */
const withSection = (
  suffix: string,
  section: Partial<BetterStack.Incidents.StatusPageSectionProps>,
  on: "A" | "B" = "A",
) =>
  Effect.gen(function* () {
    const page = (id: "A" | "B") =>
      BetterStack.Incidents.StatusPage(`Page${id}`, {
        companyName: "Alchemy test",
        subdomain: name(`status-page-section-${suffix}-${id.toLowerCase()}`),
        timezone: "UTC",
        published: false,
        subscribable: false,
      });
    const a = yield* page("A");
    // Page B is created in the same deploy that moves the section to it: the section's
    // `statusPageId` is still unresolved when that deploy is planned.
    const b = on === "B" ? yield* page("B") : undefined;
    const created = yield* BetterStack.Incidents.StatusPageSection("Section", {
      ...section,
      statusPageId: on === "A" ? a.id : b!.id,
    });
    return { a, b, section: created };
  });

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create
      const { a, section: created } = yield* stack.deploy(
        withSection("main", { name: "Website", position: 0 }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.statusPageId).toEqual(a.id);
      expect(created.name).toEqual("Website");
      expect((yield* getSection(a.id, created.id))?.name).toEqual("Website");

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(withSection("main", { name: "Website", position: 0 }));
      expect(writes()).toEqual(before);

      // Update in place
      const { section: updated } = yield* stack.deploy(
        withSection("main", { name: "Website and API", position: 0 }),
      );
      expect(updated.id).toEqual(created.id);
      expect((yield* getSection(a.id, created.id))?.name).toEqual("Website and API");

      // list (per page) and lookup, both carrying the page
      const provider = yield* Provider.findProvider(BetterStack.Incidents.StatusPageSection);
      const listed = (yield* provider.list()).find((section) => section.id === created.id);
      expect(listed?.statusPageId).toEqual(a.id);
      const found = yield* provider.lookup!({ statusPageId: a.id, id: created.id });
      expect(found?.name).toEqual("Website and API");
      expect(found?.statusPageId).toEqual(a.id);

      // Delete
      yield* stack.destroy();
      expect(yield* getSection(a.id, created.id)).toBeUndefined();
    }),
  options,
);

run(
  "moving a section to a page created in the same deploy replaces it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(withSection("move", { name: "API" }, "A"));
      const second = yield* stack.deploy(withSection("move", { name: "API" }, "B"));
      expect(second.section.statusPageId).toEqual(second.b!.id);
      expect(yield* getSection(first.a.id, first.section.id)).toBeUndefined();
      expect((yield* getSection(second.b!.id, second.section.id))?.name).toEqual("API");
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "write-only fixedPosition never causes a write on redeploy",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      yield* stack.deploy(
        withSection("fixed", { name: "Pinned", position: 0, fixedPosition: true }),
      );
      const before = writes();
      yield* stack.deploy(
        withSection("fixed", { name: "Pinned", position: 0, fixedPosition: true }),
      );
      expect(writes()).toEqual(before);
      yield* stack.destroy();
    }),
  offline,
);

run(
  "a section deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(withSection("oob", { name: "Jobs" }));
      yield* sdk(
        Incidents.deleteStatusPageSection({ statusPageId: first.a.id, id: first.section.id }),
      );
      const again = yield* stack.deploy(withSection("oob", { name: "Background jobs" }));
      expect(again.section.id).not.toEqual(first.section.id);
      expect((yield* getSection(first.a.id, again.section.id))?.name).toEqual("Background jobs");
      yield* stack.destroy();
    }),
  options,
);

run(
  "a non-numeric position fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          withSection("bad", {
            name: "Bad",
            // Deliberately the wrong type. (The live API coerces 1.5 to 1, and answers
            // `{"errors":{"sort_index":["is not a number"]}}` for this.)
            position: "abc" as unknown as number,
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "the documented example deploys",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { page, website, api } = yield* stack.deploy(
        Effect.gen(function* () {
          const page = yield* BetterStack.Incidents.StatusPage("status", {
            companyName: "Acme Cloud",
            timezone: "UTC",
          });
          const website = yield* BetterStack.Incidents.StatusPageSection("website", {
            statusPageId: page.id,
            name: "Website",
            position: 0,
          });
          const api = yield* BetterStack.Incidents.StatusPageSection("api", {
            statusPageId: page.id,
            name: "API",
            position: 1,
          });
          return { page, website, api };
        }),
      );
      expect([website.statusPageId, api.statusPageId]).toEqual([page.id, page.id]);
      yield* stack.destroy();
    }),
  offline,
);
