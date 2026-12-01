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

/** The live page, or `undefined` once it is gone. */
const getPage = (id: string) =>
  sdk(Incidents.getStatusPage({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () => (mode === "offline" ? mock.requests().filter((r) => r.method !== "GET") : []);

/** Live-safe: unpublished, nobody can subscribe. */
const props = (
  suffix: string,
  overrides: Partial<BetterStack.Incidents.StatusPageProps> = {},
): BetterStack.Incidents.StatusPageProps => ({
  companyName: "Alchemy test",
  subdomain: name(`status-page-${suffix}`),
  timezone: "UTC",
  published: false,
  subscribable: false,
  ...overrides,
});

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create
      const created = yield* stack.deploy(
        BetterStack.Incidents.StatusPage(
          "Status",
          props("main", { companyUrl: "https://example.com", history: 30 }),
        ),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.subdomain).toEqual(name("status-page-main"));
      expect(created.companyName).toEqual("Alchemy test");
      expect(created.companyUrl).toEqual("https://example.com");
      expect(created.published).toEqual(false);
      expect((yield* getPage(created.id))?.history).toEqual(30);

      // No-op redeploy: no write reaches the API
      const before = writes().length;
      yield* stack.deploy(
        BetterStack.Incidents.StatusPage(
          "Status",
          props("main", { companyUrl: "https://example.com", history: 30 }),
        ),
      );
      expect(writes().length).toEqual(before);

      // Update in place; removing companyUrl clears it with null
      const updated = yield* stack.deploy(
        BetterStack.Incidents.StatusPage(
          "Status",
          props("main", { companyName: "Alchemy test, renamed", history: 30, announcement: "Hi" }),
        ),
      );
      expect(updated.id).toEqual(created.id);
      const live = yield* getPage(created.id);
      expect(live?.companyName).toEqual("Alchemy test, renamed");
      expect(live?.announcement).toEqual("Hi");
      expect(live?.companyUrl).toBeNull();

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Incidents.StatusPage);
      expect((yield* provider.list()).map((page) => page.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.announcement).toEqual("Hi");

      // Delete
      yield* stack.destroy();
      expect(yield* getPage(created.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "a generated subdomain is lowercase and kept across updates",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { subdomain: _, ...rest } = props("generated");
      const created = yield* stack.deploy(BetterStack.Incidents.StatusPage("Generated", rest));
      expect(created.subdomain).toEqual(expect.stringMatching(/^[a-z0-9][a-z0-9_-]{0,62}$/));
      const updated = yield* stack.deploy(
        BetterStack.Incidents.StatusPage("Generated", { ...rest, companyName: "Renamed" }),
      );
      expect(updated.id).toEqual(created.id);
      expect(updated.subdomain).toEqual(created.subdomain);
      yield* stack.destroy();
    }),
  offline,
);

test.provider.skipIf(mode !== "offline")(
  "changing teamId replaces the page",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Incidents.StatusPage("Team", props("team", { teamId: "t1001" })),
      );
      const second = yield* stack.deploy(
        BetterStack.Incidents.StatusPage("Team", props("team", { teamId: "t1002" })),
      );
      expect(second.id).not.toEqual(first.id);
      const creates = mock
        .requests({ operationId: "create_status_page" })
        .filter((r) => r.query.team_id === "t1001" || r.query.team_id === "t1002")
        .map((r) => r.query.team_id);
      expect(creates).toEqual(["t1001", "t1002"]);
      // The subdomain is unique across Better Stack and kept: the old page goes first.
      const order = mock
        .requests({ writes: true })
        .filter(
          (r) => r.operationId === "create_status_page" || r.operationId === "delete_status_page",
        )
        .filter((r) => r.query.team_id === "t1001" || r.query.team_id === "t1002")
        .map((r) => `${r.operationId}:${r.query.team_id}`);
      expect(order).toEqual([
        "create_status_page:t1001",
        "delete_status_page:t1001",
        "create_status_page:t1002",
      ]);
      const gone = yield* Effect.flip(
        sdk(Incidents.getStatusPage({ id: first.id, teamId: "t1001" })),
      );
      expect(gone._tag).toEqual("NotFound");
      yield* stack.destroy();
    }),
  offline,
);

test.provider.skipIf(mode !== "offline")(
  "the write-only password is compared against the previous props and cleared with null",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const locked = (password: string) =>
        BetterStack.Incidents.StatusPage(
          "Private",
          props("private", { passwordEnabled: true, password: Redacted.make(password) }),
        );
      const created = yield* stack.deploy(locked("first-secret"));
      expect("password" in created).toEqual(false);
      const toIt = () => writes().filter((r) => r.path.includes(created.id));
      expect(toIt()).toEqual([]);

      // Same password: nothing to write even though the API never returns it.
      yield* stack.deploy(locked("first-secret"));
      expect(toIt()).toEqual([]);

      // A new password is sent.
      yield* stack.deploy(locked("second-secret"));
      expect(toIt().map((r) => (r.body as Record<string, unknown>).password)).toEqual([
        "second-secret",
      ]);

      // Removing it sends null.
      yield* stack.deploy(BetterStack.Incidents.StatusPage("Private", props("private")));
      expect((toIt().at(-1)!.body as Record<string, unknown>).password).toBeNull();
      yield* stack.destroy();
    }),
  offline,
);

run(
  "a page deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(BetterStack.Incidents.StatusPage("Oob", props("oob")));
      yield* sdk(Incidents.deleteStatusPage({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Incidents.StatusPage("Oob", props("oob", { companyName: "Again" })),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getPage(again.id))?.companyName).toEqual("Again");
      yield* stack.destroy();
      expect(yield* getPage(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.incidents)(
  "an existing page with the same subdomain is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const outside = yield* sdk(
        Incidents.createStatusPage({ ...props("adopt"), subdomain: name("status-page-adopt") }),
      );
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.StatusPage("Adopt", props("adopt", { companyName: "Adopted" })),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getPage(outside.id))?.companyName).toEqual("Adopted");
      yield* stack.destroy();
      expect(yield* getPage(outside.id)).toBeUndefined();
    }),
  options,
);

run(
  "an unknown design fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Incidents.StatusPage("Bad", props("bad", { design: "v9" }))),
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
      const { status, page, resources, internal } = yield* stack.deploy(
        Effect.gen(function* () {
          const status = yield* BetterStack.Incidents.StatusPage("status", {
            companyName: "Acme Cloud",
            companyUrl: "https://acme.example.com",
            subdomain: "acme-cloud-status",
            customDomain: "status.acme.example.com",
            timezone: "UTC",
            design: "v2",
            theme: "system",
            subscribable: true,
            automaticReports: true,
          });

          const website = yield* BetterStack.Incidents.Monitor("website", {
            url: "https://acme.example.com",
            monitorType: "status",
          });
          const api = yield* BetterStack.Incidents.Monitor("api", {
            url: "https://api.acme.example.com/health",
            monitorType: "status",
          });
          const page = yield* BetterStack.Incidents.StatusPage("sectioned", {
            companyName: "Acme Cloud",
            timezone: "UTC",
          });
          const core = yield* BetterStack.Incidents.StatusPageSection("core", {
            statusPageId: page.id,
            name: "Core services",
            position: 0,
          });
          const websiteItem = yield* BetterStack.Incidents.StatusPageResource("website-item", {
            statusPageId: page.id,
            statusPageSectionId: core.id,
            resourceType: "Monitor",
            resourceId: website.id,
            publicName: "Website",
            widgetType: "history",
          });
          const apiItem = yield* BetterStack.Incidents.StatusPageResource("api-item", {
            statusPageId: page.id,
            statusPageSectionId: core.id,
            resourceType: "Monitor",
            resourceId: api.id,
            publicName: "Public API",
            widgetType: "response_times",
          });

          const internal = yield* BetterStack.Incidents.StatusPage("internal", {
            companyName: "Acme internal",
            timezone: "UTC",
            passwordEnabled: true,
            password: Redacted.make(process.env.STATUS_PAGE_PASSWORD ?? ""),
            hideFromSearchEngines: true,
          });
          return { status, page, resources: [websiteItem, apiItem], internal };
        }),
      );
      expect(status.customDomain).toEqual("status.acme.example.com");
      expect(resources.map((r) => r.statusPageId)).toEqual([page.id, page.id]);
      expect(internal.passwordEnabled).toEqual(true);
      yield* stack.destroy();
    }),
  offline,
);
