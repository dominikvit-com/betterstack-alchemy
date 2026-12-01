import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import { enabled, isolated, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
/** A free-plan account of its own (`plan: "free"` must not reach the other tests). */
const freePlan = isolated("free-plan");
const adopting = Test.make({ providers: providers(), adopt: true });

/**
 * The catalog needs a paid plan. The live test team (free plan) refuses every
 * create with `403 Forbidden: You can't add a Catalog relation. Please upgrade
 * your account to add Catalog relations.`, so the live lifecycle runs only with
 * `BETTERSTACK_TEST_CATALOG=1` (on a team that has it); the probe below asserts
 * the refusal otherwise.
 */
const gated = mode === "live" && process.env.BETTERSTACK_TEST_CATALOG !== "1";

const options = {
  tags: ["provider:betterstack:incidents", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
};
const offline = { tags: ["provider:betterstack:incidents", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(!enabled.incidents || gated);

/** The live relation, or `undefined` once it is gone. */
const getRelation = (id: string) =>
  sdk(Incidents.getCatalogRelation({ id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** Column names and primary flags, as configured. */
const columns = (relation: Incidents.CatalogRelation | undefined) =>
  relation?.attributes?.map((attribute) => [attribute.name, attribute.primary ?? false]);

const services = [{ name: "Service", primary: true }, { name: "Owner" }];

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const relationName = name("catalog-relation");

      // Create
      const created = yield* stack.deploy(
        BetterStack.Incidents.CatalogRelation("Services", {
          name: relationName,
          description: "Who owns each service",
          attributes: services,
        }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(relationName);
      expect(created.description).toEqual("Who owns each service");
      expect(columns(created)).toEqual([
        ["Service", true],
        ["Owner", false],
      ]);
      expect((yield* getRelation(created.id))?.name).toEqual(relationName);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(
        BetterStack.Incidents.CatalogRelation("Services", {
          name: relationName,
          description: "Who owns each service",
          attributes: services,
        }),
      );
      expect(writes()).toEqual(before);

      // Update in place: a new column, match mode; removing description clears it
      const updated = yield* stack.deploy(
        BetterStack.Incidents.CatalogRelation("Services", {
          name: relationName,
          matchMode: "all",
          attributes: [...services, { name: "Escalation policy" }],
        }),
      );
      expect(updated.id).toEqual(created.id);
      const live = yield* getRelation(created.id);
      expect(live?.matchMode).toEqual("all");
      expect(live?.description).toBeNull();
      expect(columns(live)).toEqual([
        ["Service", true],
        ["Owner", false],
        ["Escalation policy", false],
      ]);

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Incidents.CatalogRelation);
      expect((yield* provider.list()).map((relation) => relation.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.matchMode).toEqual("all");

      // Delete
      yield* stack.destroy();
      expect(yield* getRelation(created.id)).toBeUndefined();
    }),
  options,
);

run(
  "a generated name is kept across updates",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(
        BetterStack.Incidents.CatalogRelation("Generated", { attributes: services }),
      );
      expect(created.name).toEqual(expect.stringMatching(/^[A-Za-z0-9]/));
      const updated = yield* stack.deploy(
        BetterStack.Incidents.CatalogRelation("Generated", {
          attributes: services,
          description: "described",
        }),
      );
      expect(updated.id).toEqual(created.id);
      expect(updated.name).toEqual(created.name);
      yield* stack.destroy();
      expect(yield* getRelation(created.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "changing teamId or organizationId replaces the relation",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Incidents.CatalogRelation("Team", { teamId: "t1001", attributes: services }),
      );
      const second = yield* stack.deploy(
        BetterStack.Incidents.CatalogRelation("Team", { teamId: "t1002", attributes: services }),
      );
      expect(second.id).not.toEqual(first.id);
      const gone = yield* Effect.flip(
        sdk(Incidents.getCatalogRelation({ id: first.id, teamId: "t1001" })),
      );
      expect(gone._tag).toEqual("NotFound");

      // organizationId is never returned: its change is detected against the previous props.
      const third = yield* stack.deploy(
        BetterStack.Incidents.CatalogRelation("Team", {
          teamId: "t1002",
          organizationId: "42",
          attributes: services,
        }),
      );
      expect(third.id).not.toEqual(second.id);
      const before = writes();
      yield* stack.deploy(
        BetterStack.Incidents.CatalogRelation("Team", {
          teamId: "t1002",
          organizationId: "42",
          attributes: services,
        }),
      );
      expect(writes()).toEqual(before);
      yield* stack.destroy();
    }),
  offline,
);

run(
  "a relation deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const relationName = name("catalog-relation-oob");
      const first = yield* stack.deploy(
        BetterStack.Incidents.CatalogRelation("Oob", { name: relationName, attributes: services }),
      );
      yield* sdk(Incidents.deleteCatalogRelation({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Incidents.CatalogRelation("Oob", {
          name: relationName,
          description: "again",
          attributes: services,
        }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getRelation(again.id))?.description).toEqual("again");
      yield* stack.destroy();
      expect(yield* getRelation(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.incidents || gated)(
  "an existing relation with the same name is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const relationName = name("catalog-relation-adopt");
      const outside = yield* sdk(
        Incidents.createCatalogRelation({ name: relationName, attributes: services }),
      );
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.CatalogRelation("Adopt", {
          name: relationName,
          description: "adopted",
          attributes: services,
        }),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getRelation(outside.id))?.description).toEqual("adopted");
      yield* stack.destroy();
      expect(yield* getRelation(outside.id)).toBeUndefined();
    }),
  options,
);

run(
  "an unknown match mode fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Incidents.CatalogRelation("Bad", {
            name: name("catalog-relation-bad"),
            matchMode: "sometimes",
            attributes: services,
          }),
        ),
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
      const { relation, record, environments } = yield* stack.deploy(
        Effect.gen(function* () {
          const services = yield* BetterStack.Incidents.CatalogRelation("services", {
            name: "Services",
            description: "Who owns each service",
            attributes: [{ name: "Service", primary: true }, { name: "Owner" }],
          });
          const record = yield* BetterStack.Incidents.CatalogRecord("checkout", {
            catalogRelationId: services.id,
            attributes: [
              {
                attribute: { name: "Service" },
                values: [{ type: "String", value: "checkout-api" }],
              },
              {
                attribute: { name: "Owner" },
                values: [{ type: "String", value: "Payments team" }],
              },
            ],
          });
          const environments = yield* BetterStack.Incidents.CatalogRelation(
            "service-environments",
            {
              name: "Service environments",
              matchMode: "all",
              attributes: [
                { name: "Service", primary: true },
                { name: "Environment", primary: true },
                { name: "Escalation policy" },
              ],
            },
          );
          return { relation: services, record, environments };
        }),
      );
      expect(record.catalogRelationId).toEqual(relation.id);
      expect(environments.matchMode).toEqual("all");
      yield* stack.destroy();
    }),
  offline,
);

freePlan.test.provider.skipIf(!enabled.incidents || (mode === "live" && !gated))(
  "a plan without the catalog refuses the create with a typed Forbidden",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Offline a free-plan account of its own answers the live team's refusal; live it is the real one.
      if (mode === "offline") freePlan.mock.configure({ plan: "free" });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Incidents.CatalogRelation("Probe", {
            name: name("catalog-relation-probe"),
            attributes: services,
          }),
        ),
      );
      expect(error._tag).toEqual("Forbidden");
      expect((error as { body?: { errors?: unknown } }).body?.errors).toEqual(
        "You can't add a Catalog relation. Please upgrade your account to add Catalog relations.",
      );
      yield* stack.destroy();
    }),
  options,
);
