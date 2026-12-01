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
/**
 * Records live in catalog relations, which need a paid plan: the live test
 * team refuses them (see CatalogRelation.test.ts). The live lifecycle runs only
 * with `BETTERSTACK_TEST_CATALOG=1`.
 */
const gated = mode === "live" && process.env.BETTERSTACK_TEST_CATALOG !== "1";
const run = test.provider.skipIf(!enabled.incidents || gated);

/** The live record, or `undefined` once it is gone. */
const getRecord = (catalogRelationId: string, id: string) =>
  sdk(Incidents.getCatalogRecord({ catalogRelationId, id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** Column → its String values, as configured. */
const values = (record: Incidents.CatalogRecord | undefined) =>
  Object.fromEntries(
    (record?.attributes ?? []).map((entry) => [
      entry.attribute.name,
      entry.values.map((value) => value.value ?? value.itemId),
    ]),
  );

const text = (value: string) => [{ type: "String", value }];

/** A relation and one record in it, deployed together. */
const withRecord = (suffix: string, owner: string, relation = "A") =>
  Effect.gen(function* () {
    const a = yield* BetterStack.Incidents.CatalogRelation("A", {
      name: name(`catalog-record-${suffix}-a`),
      attributes: [{ name: "Service", primary: true }, { name: "Owner" }],
    });
    const b = yield* BetterStack.Incidents.CatalogRelation("B", {
      name: name(`catalog-record-${suffix}-b`),
      attributes: [{ name: "Service", primary: true }, { name: "Owner" }],
    });
    const record = yield* BetterStack.Incidents.CatalogRecord("Checkout", {
      catalogRelationId: relation === "A" ? a.id : b.id,
      attributes: [
        { attribute: { name: "Service" }, values: text("checkout-api") },
        { attribute: { name: "Owner" }, values: text(owner) },
      ],
    });
    return { a, b, record };
  });

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create
      const { a, record: created } = yield* stack.deploy(withRecord("main", "Payments team"));
      expect(created.id).toEqual(expect.any(String));
      expect(created.catalogRelationId).toEqual(a.id);
      expect(values(created)).toEqual({ Service: ["checkout-api"], Owner: ["Payments team"] });
      expect(values(yield* getRecord(a.id, created.id))).toEqual({
        Service: ["checkout-api"],
        Owner: ["Payments team"],
      });

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(withRecord("main", "Payments team"));
      expect(writes()).toEqual(before);

      // Update in place
      const { record: updated } = yield* stack.deploy(withRecord("main", "Platform team"));
      expect(updated.id).toEqual(created.id);
      expect(values(yield* getRecord(a.id, created.id)).Owner).toEqual(["Platform team"]);

      // list (per relation) and lookup, both carrying the relation
      const provider = yield* Provider.findProvider(BetterStack.Incidents.CatalogRecord);
      const listed = (yield* provider.list()).find((record) => record.id === created.id);
      expect(listed?.catalogRelationId).toEqual(a.id);
      const found = yield* provider.lookup!({ catalogRelationId: a.id, id: created.id });
      expect(found?.catalogRelationId).toEqual(a.id);
      expect(values(found).Owner).toEqual(["Platform team"]);

      // Delete
      yield* stack.destroy();
      expect(yield* getRecord(a.id, created.id)).toBeUndefined();
    }),
  options,
);

run(
  "moving a record to another relation replaces it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(withRecord("move", "Payments team", "A"));
      const second = yield* stack.deploy(withRecord("move", "Payments team", "B"));
      expect(second.record.catalogRelationId).toEqual(first.b.id);
      expect(yield* getRecord(first.a.id, first.record.id)).toBeUndefined();
      expect(values(yield* getRecord(first.b.id, second.record.id)).Service).toEqual([
        "checkout-api",
      ]);
      yield* stack.destroy();
    }),
  options,
);

run(
  "a record deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(withRecord("oob", "Payments team"));
      yield* sdk(
        Incidents.deleteCatalogRecord({ catalogRelationId: first.a.id, id: first.record.id }),
      );
      const again = yield* stack.deploy(withRecord("oob", "Platform team"));
      expect(again.record.id).not.toEqual(first.record.id);
      expect(values(yield* getRecord(first.a.id, again.record.id)).Owner).toEqual([
        "Platform team",
      ]);
      yield* stack.destroy();
      expect(yield* getRecord(first.a.id, again.record.id)).toBeUndefined();
    }),
  options,
);

run(
  "a record without attributes fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          Effect.gen(function* () {
            const relation = yield* BetterStack.Incidents.CatalogRelation("Relation", {
              name: name("catalog-record-bad"),
              attributes: [{ name: "Service", primary: true }],
            });
            return yield* BetterStack.Incidents.CatalogRecord("Bad", {
              catalogRelationId: relation.id,
              // Deliberately missing: the API requires attributes.
              attributes: undefined as unknown as [],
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
  "a record references a monitor by id",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { monitor, routing, record } = yield* stack.deploy(
        Effect.gen(function* () {
          // Live-safe: a paused monitor with every channel off.
          const monitor = yield* BetterStack.Incidents.Monitor("Checkout", {
            url: "https://example.com/checkout",
            monitorType: "status",
            pronounceableName: name("catalog-record-monitor"),
            paused: true,
            call: false,
            sms: false,
            email: false,
            push: false,
            criticalAlert: false,
          });
          const routing = yield* BetterStack.Incidents.CatalogRelation("Routing", {
            name: name("catalog-record-routing"),
            attributes: [{ name: "Service", primary: true }, { name: "Health check" }],
          });
          const record = yield* BetterStack.Incidents.CatalogRecord("PaymentsApi", {
            catalogRelationId: routing.id,
            attributes: [
              { attribute: { name: "Service" }, values: text("payments-api") },
              {
                attribute: { name: "Health check" },
                values: [{ type: "Monitor", itemId: monitor.id }],
              },
            ],
          });
          return { monitor, routing, record };
        }),
      );
      const live = yield* getRecord(routing.id, record.id);
      const reference = live?.attributes?.find((entry) => entry.attribute.name === "Health check");
      expect(reference?.values[0]?.type).toEqual("Monitor");
      expect(reference?.values[0]?.itemId).toEqual(monitor.id);
      yield* stack.destroy();
      expect(yield* getRecord(routing.id, record.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "the documented example deploys (offline: the policy pages people)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { policy, record } = yield* stack.deploy(
        Effect.gen(function* () {
          const policy = yield* BetterStack.Incidents.EscalationPolicy("payments", {
            name: "Payments on-call",
            steps: [
              { type: "escalation", waitBefore: 0, stepMembers: [{ type: "current_on_call" }] },
            ],
          });
          const routing = yield* BetterStack.Incidents.CatalogRelation("routing", {
            name: "Service routing",
            attributes: [{ name: "Service", primary: true }, { name: "Escalation policy" }],
          });
          const record = yield* BetterStack.Incidents.CatalogRecord("payments-api", {
            catalogRelationId: routing.id,
            attributes: [
              {
                attribute: { name: "Service" },
                values: [{ type: "String", value: "payments-api" }],
              },
              {
                attribute: { name: "Escalation policy" },
                values: [{ type: "EscalationPolicy", itemId: policy.id }],
              },
            ],
          });
          return { policy, record };
        }),
      );
      expect(values(record)["Escalation policy"]).toEqual([policy.id]);
      yield* stack.destroy();
    }),
  offline,
);

test.provider.skipIf(mode !== "offline")(
  "a record this stack doesn't manage is looked up through its relation",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const relation = yield* sdk(
        Incidents.createCatalogRelation({
          name: name("catalog-record-lookup"),
          attributes: [{ name: "Service", primary: true }],
        }),
      );
      const outside = yield* sdk(
        Incidents.createCatalogRecord({
          catalogRelationId: relation.id,
          attributes: [{ attribute: { name: "Service" }, values: text("billing-api") }],
        }),
      );
      const page = yield* stack.deploy(
        Effect.gen(function* () {
          const row = BetterStack.Incidents.CatalogRecord.lookup({
            catalogRelationId: relation.id,
            id: outside.id,
          });
          return yield* BetterStack.Incidents.StatusPage("Status", {
            companyName: row.id,
            subdomain: name("catalog-record-lookup-page"),
            timezone: "UTC",
          });
        }),
      );
      expect(page.companyName).toEqual(outside.id);
      yield* stack.destroy();
      expect((yield* getRecord(relation.id, outside.id))?.id).toEqual(outside.id);
    }),
  offline,
);
