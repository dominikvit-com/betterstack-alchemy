/**
 * `Incidents.StatusPageSubscriber` is offline only: Better Stack e-mails a
 * subscriber whenever its page posts a report or update, and live tests may
 * never notify a human (AGENTS.md, "Nothing may notify a human").
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Drift from "alchemy/Drift";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import { mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = { tags: ["provider:betterstack:incidents", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(mode !== "offline");

/** The subscriber, or `undefined` once it is gone. */
const getSubscriber = (statusPageId: string, id: string) =>
  sdk(Incidents.getStatusPageSubscriber({ statusPageId, id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

const writes = () => mock.requests().filter((r) => r.method !== "GET").length;

/** `@example.com` addresses only; offline nothing is sent anyway. */
const address = (suffix: string) => `${name(`subscriber-${suffix}`)}@example.com`;

/** A page with one resource (a monitor) and a subscriber on it. */
const pageWith = (
  suffix: string,
  subscriber: Partial<BetterStack.Incidents.StatusPageSubscriberProps> & {
    /** Follow the monitor's resource only. */
    readonly onlyApi?: boolean;
  },
) =>
  Effect.gen(function* () {
    const monitor = yield* BetterStack.Incidents.Monitor("monitor", {
      url: "https://api.acme.example.com/health",
      monitorType: "status",
      paused: true,
    });
    const page = yield* BetterStack.Incidents.StatusPage("page", {
      companyName: "Alchemy test",
      subdomain: name(`subscriber-page-${suffix}`),
      timezone: "UTC",
      published: false,
    });
    const api = yield* BetterStack.Incidents.StatusPageResource("api-item", {
      statusPageId: page.id,
      resourceType: "Monitor",
      resourceId: monitor.id,
      publicName: "Public API",
    });
    const { onlyApi, ...props } = subscriber;
    const created = yield* BetterStack.Incidents.StatusPageSubscriber("subscriber", {
      statusPageId: page.id,
      email: address(suffix),
      ...(onlyApi ? { statusPageResourceIds: [api.id] } : {}),
      ...props,
    });
    return { page, api, subscriber: created };
  });

run(
  "create, no-op, follow some resources then the whole page in place, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { page, api, subscriber } = yield* stack.deploy(pageWith("main", { onlyApi: true }));
      expect(subscriber.id).toEqual(expect.any(String));
      expect(subscriber.statusPageId).toEqual(page.id);
      expect(subscriber.email).toEqual(address("main"));
      // The API answers the resource ids as numbers: the attributes carry strings, like the props.
      expect(subscriber.statusPageResourceIds).toEqual([api.id]);
      const live = yield* getSubscriber(page.id, subscriber.id);
      expect(live?.statusPageResourceIds?.map(String)).toEqual([api.id]);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(pageWith("main", { onlyApi: true }));
      expect(writes()).toEqual(before);

      // Removing the selection follows the whole page again: `[]` in place
      const mark = mock.mark();
      const whole = yield* stack.deploy(pageWith("main", {}));
      expect(whole.subscriber.id).toEqual(subscriber.id);
      const patches = mock.requests({ operationId: "update_status_page_subscriber", since: mark });
      expect(patches.map((r) => r.body)).toEqual([{ status_page_resource_ids: [] }]);
      expect((yield* getSubscriber(page.id, subscriber.id))?.statusPageResourceIds).toEqual([]);

      // ...and back to the API only
      const again = yield* stack.deploy(pageWith("main", { onlyApi: true }));
      expect(again.subscriber.id).toEqual(subscriber.id);
      expect(
        (yield* getSubscriber(page.id, subscriber.id))?.statusPageResourceIds?.map(String),
      ).toEqual([api.id]);

      // list (per page) and lookup by id and by e-mail (ignoring case)
      const provider = yield* Provider.findProvider(BetterStack.Incidents.StatusPageSubscriber);
      const listed = (yield* provider.list()).find((item) => item.id === subscriber.id);
      expect(listed?.statusPageId).toEqual(page.id);
      expect(listed?.statusPageResourceIds).toEqual([api.id]);
      expect(
        (yield* provider.lookup!({ statusPageId: page.id, id: subscriber.id }))?.email,
      ).toEqual(address("main"));
      expect(
        (yield* provider.lookup!({ statusPageId: page.id, email: address("main").toUpperCase() }))
          ?.id,
      ).toEqual(subscriber.id);
      expect(
        yield* provider.lookup!({ statusPageId: page.id, email: address("nobody") }),
      ).toBeUndefined();

      // Delete
      yield* stack.destroy();
      expect(yield* getSubscriber(page.id, subscriber.id)).toBeUndefined();
    }),
  options,
);

run(
  "a new address replaces the subscriber; a change of case only unsubscribes first",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(pageWith("replace", {}));

      // Another address: a new subscriber, the old one unsubscribed
      const other = address("replace-other");
      const second = yield* stack.deploy(pageWith("replace", { email: other }));
      expect(second.subscriber.id).not.toEqual(first.subscriber.id);
      expect(second.subscriber.email).toEqual(other);
      expect(yield* getSubscriber(first.page.id, first.subscriber.id)).toBeUndefined();

      // The same address in capitals: the old subscription goes before the new one is made
      const mark = mock.mark();
      const third = yield* stack.deploy(pageWith("replace", { email: other.toUpperCase() }));
      expect(third.subscriber.id).not.toEqual(second.subscriber.id);
      const order = mock
        .requests({ since: mark, writes: true })
        .map((r) => r.operationId)
        .filter((op) => op?.endsWith("status_page_subscriber"));
      expect(order).toEqual(["delete_status_page_subscriber", "create_status_page_subscriber"]);
      yield* stack.destroy();
    }),
  options,
);

run(
  "moving the subscriber to a page created in the same deploy replaces it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const pageOf = (id: string) =>
        BetterStack.Incidents.StatusPage(id, {
          companyName: "Alchemy test",
          subdomain: name(`subscriber-move-${id.toLowerCase()}`),
          timezone: "UTC",
          published: false,
        });
      const program = (on: "A" | "B") =>
        Effect.gen(function* () {
          const page = yield* pageOf(`Page${on}`);
          return yield* BetterStack.Incidents.StatusPageSubscriber("subscriber", {
            statusPageId: page.id,
            email: address("move"),
          });
        });
      const first = yield* stack.deploy(program("A"));
      const second = yield* stack.deploy(program("B"));
      expect(second.statusPageId).not.toEqual(first.statusPageId);
      expect(second.id).not.toEqual(first.id);
      expect(yield* getSubscriber(first.statusPageId, first.id)).toBeUndefined();
      yield* stack.destroy();
    }),
  options,
);

run(
  "changed or unsubscribed out of band: an unchanged deploy doesn't notice, drift repair converges",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { page, api, subscriber } = yield* stack.deploy(pageWith("oob", { onlyApi: true }));
      const drift = { name: stack.name, stage: stack.stage };

      // The selection widened by hand
      yield* sdk(
        Incidents.updateStatusPageSubscriber({
          statusPageId: page.id,
          id: subscriber.id,
          statusPageResourceIds: [],
        }),
      );
      yield* stack.deploy(pageWith("oob", { onlyApi: true }));
      expect((yield* getSubscriber(page.id, subscriber.id))?.statusPageResourceIds).toEqual([]);
      const detected = yield* Drift.detect(drift).pipe(Effect.provide(stack.state));
      expect(detected.resources.subscriber?.action).toEqual("drifted");
      const repaired = yield* Drift.repair(drift).pipe(Effect.provide(stack.state));
      expect(repaired.resources.subscriber?.action).toEqual("repaired");
      expect(
        (yield* getSubscriber(page.id, subscriber.id))?.statusPageResourceIds?.map(String),
      ).toEqual([api.id]);

      // Unsubscribed by hand
      yield* sdk(
        Incidents.deleteStatusPageSubscriber({ statusPageId: page.id, id: subscriber.id }),
      );
      yield* stack.deploy(pageWith("oob", { onlyApi: true }));
      expect(yield* getSubscriber(page.id, subscriber.id)).toBeUndefined();
      const recreated = yield* Drift.repair(drift).pipe(Effect.provide(stack.state));
      expect(recreated.resources.subscriber?.action).toEqual("recreated");
      const back = recreated.resources.subscriber?.attr as { id: string };
      expect((yield* getSubscriber(page.id, back.id))?.email).toEqual(address("oob"));
      yield* stack.destroy();
    }),
  options,
);

run(
  "deleting the page first: destroying the subscriber still succeeds",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { page, subscriber } = yield* stack.deploy(pageWith("parent", {}));
      yield* sdk(Incidents.deleteStatusPage({ id: page.id }));
      expect(yield* getSubscriber(page.id, subscriber.id)).toBeUndefined();
      const provider = yield* Provider.findProvider(BetterStack.Incidents.StatusPageSubscriber);
      expect(yield* provider.lookup!({ statusPageId: page.id, id: subscriber.id })).toBeUndefined();
      yield* stack.destroy();
    }),
  options,
);

adopting.test.provider.skipIf(mode !== "offline")(
  "an existing subscription of the address (in any case) is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const program = pageWith("adopt", { onlyApi: true });
      // The page and its resource first, then the address subscribed outside the stack.
      const { page, api } = yield* stack.deploy(
        Effect.gen(function* () {
          const monitor = yield* BetterStack.Incidents.Monitor("monitor", {
            url: "https://api.acme.example.com/health",
            monitorType: "status",
            paused: true,
          });
          const page = yield* BetterStack.Incidents.StatusPage("page", {
            companyName: "Alchemy test",
            subdomain: name("subscriber-page-adopt"),
            timezone: "UTC",
            published: false,
          });
          const api = yield* BetterStack.Incidents.StatusPageResource("api-item", {
            statusPageId: page.id,
            resourceType: "Monitor",
            resourceId: monitor.id,
            publicName: "Public API",
          });
          return { page, api };
        }),
      );
      const outside = yield* sdk(
        Incidents.createStatusPageSubscriber({
          statusPageId: page.id,
          email: address("adopt").toUpperCase(),
        }),
      );
      const mark = mock.mark();
      const { subscriber } = yield* stack.deploy(program);
      expect(subscriber.id).toEqual(outside.id);
      expect(mock.requests({ operationId: "create_status_page_subscriber", since: mark })).toEqual(
        [],
      );
      expect(
        (yield* getSubscriber(page.id, outside.id))?.statusPageResourceIds?.map(String),
      ).toEqual([api.id]);
      yield* stack.destroy();
      expect(yield* getSubscriber(page.id, outside.id)).toBeUndefined();
    }),
  options,
);

run(
  "an e-mail lookup matching two subscribers fails with AmbiguousLookup",
  () =>
    Effect.gen(function* () {
      const page = mock.seed("incidents", "Incidents.StatusPage", {
        subdomain: name("subscriber-amb"),
      });
      const scope = { scope: { status_page_id: page.id } };
      const email = address("amb");
      mock.seed("incidents", "Incidents.StatusPageSubscriber", { email }, scope);
      mock.seed(
        "incidents",
        "Incidents.StatusPageSubscriber",
        { email: email.toUpperCase() },
        scope,
      );
      const provider = yield* Provider.findProvider(BetterStack.Incidents.StatusPageSubscriber);
      const error = yield* Effect.flip(provider.lookup!({ statusPageId: page.id, email }));
      expect(error._tag).toEqual("AmbiguousLookup");
    }),
  options,
);

run(
  "a rejected subscription fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The spec has no e-mail format: offline the mock is told to refuse it.
      mock.failNext({ operationId: "create_status_page_subscriber" }, { status: 422 });
      const error = yield* Effect.flip(stack.deploy(pageWith("bad", { email: "not-an-address" })));
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

run(
  "the documentation examples plan",
  (stack) =>
    Effect.gen(function* () {
      const plan = yield* stack.plan(
        Effect.gen(function* () {
          const monitor = yield* BetterStack.Incidents.Monitor("monitor", {
            url: "https://api.acme.example.com/health",
            monitorType: "status",
          });
          const page = yield* BetterStack.Incidents.StatusPage("status", {
            companyName: "Acme Cloud",
            timezone: "UTC",
          });
          const api = yield* BetterStack.Incidents.StatusPageResource("api-item", {
            statusPageId: page.id,
            resourceType: "Monitor",
            resourceId: monitor.id,
            publicName: "Public API",
          });
          yield* BetterStack.Incidents.StatusPageSubscriber("oncall", {
            statusPageId: page.id,
            email: "oncall@acme.example.com",
            statusPageResourceIds: [api.id],
          });
        }),
      );
      expect(Object.keys(plan.resources).sort()).toEqual([
        "api-item",
        "monitor",
        "oncall",
        "status",
      ]);
      // The JSDoc's lookup example type-checks (the lookup itself is tested above).
      void BetterStack.Incidents.StatusPageSubscriber.lookup({
        statusPageId: "123",
        email: "oncall@acme.example.com",
      });
    }),
  options,
);
