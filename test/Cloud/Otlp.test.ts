import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 300_000 : 60_000,
};
// The catalog lists OTLP exports as free, but this batch's live runs are
// gated with the billable ones until the owner says otherwise.
const run = test.provider.skipIf(!enabled.cloudBillable);
const offline = test.provider.skipIf(mode !== "offline");

const team = mode === "offline" ? { teamId: "t1" } : {};

/** The export as the API answers it, or `undefined` once it is gone. */
const getOtlp = (id: string) =>
  sdk(Cloud.getOtlp({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

const ENDPOINT = "https://otlp.example.com";

run(
  "create, no-op with write-only headers, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const exportName = name("otlp");
      const props = {
        ...team,
        name: exportName,
        endpoint: ENDPOINT,
        resourceTypes: ["server"],
        status: "paused" as const,
        headers: { Authorization: Redacted.make("Bearer one") },
      };

      // Create: the header values are sent, only their names come back
      const created = yield* stack.deploy(BetterStack.Cloud.Otlp("Metrics", props));
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(exportName);
      expect(created.endpoint).toEqual(ENDPOINT);
      expect(created.status).toEqual("paused");
      expect(created.headerNames).toEqual(["Authorization"]);
      expect(created).not.toHaveProperty("headers");
      expect((yield* getOtlp(created.id))?.resourceTypes).toEqual(["server"]);
      if (mode === "offline") {
        const [create] = mock.requests({ operationId: "create_otlp" }).slice(-1);
        expect((create!.body as Record<string, unknown>).headers).toEqual({
          Authorization: "Bearer one",
        });
      }

      // No-op redeploy: the write-only headers don't cause a write
      const before = writes();
      yield* stack.deploy(BetterStack.Cloud.Otlp("Metrics", props));
      expect(writes()).toEqual(before);

      // New header values: an update sends them (and only what changed)
      const mark = mode === "offline" ? mock.mark() : 0;
      const rotated = yield* stack.deploy(
        BetterStack.Cloud.Otlp("Metrics", {
          ...props,
          headers: { Authorization: Redacted.make("Bearer two") },
          temporality: "delta",
        }),
      );
      expect(rotated.id).toEqual(created.id);
      expect((yield* getOtlp(created.id))?.temporality).toEqual("delta");
      if (mode === "offline") {
        expect(
          mock.requests({ operationId: "update_otlp", since: mark }).map((r) => r.body),
        ).toEqual([{ headers: { Authorization: "Bearer two" }, temporality: "delta" }]);
      }

      // Rename in place
      const renamed = yield* stack.deploy(
        BetterStack.Cloud.Otlp("Metrics", {
          ...props,
          name: `${exportName}-renamed`,
          headers: { Authorization: Redacted.make("Bearer two") },
          temporality: "delta",
        }),
      );
      expect(renamed.id).toEqual(created.id);
      expect((yield* getOtlp(created.id))?.name).toEqual(`${exportName}-renamed`);

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.Otlp);
      expect((yield* provider.list()).map((otlp) => otlp.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.temporality).toEqual("delta");

      // Delete
      yield* stack.destroy();
      expect(yield* getOtlp(created.id)).toBeUndefined();
    }),
  options,
);

offline(
  "a team change replaces the export",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { name: name("otlp-team"), endpoint: ENDPOINT, resourceTypes: ["server"] };
      const first = yield* stack.deploy(
        BetterStack.Cloud.Otlp("Metrics", { ...props, teamId: "t1" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Cloud.Otlp("Metrics", { ...props, teamId: "t2" }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(mock.get("cloud", "otlp", second.id)?.attributes.team_id).toEqual("t2");
      expect(yield* getOtlp(first.id)).toBeUndefined();
      yield* stack.destroy();
    }),
  options,
);

run(
  "an export deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = {
        ...team,
        name: name("otlp-oob"),
        endpoint: ENDPOINT,
        resourceTypes: ["server"],
        status: "paused" as const,
      };
      const first = yield* stack.deploy(BetterStack.Cloud.Otlp("Metrics", props));
      yield* sdk(Cloud.deleteOtlp({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Cloud.Otlp("Metrics", { ...props, temporality: "delta" }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getOtlp(again.id))?.temporality).toEqual("delta");
      yield* stack.destroy();
      expect(yield* getOtlp(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloudBillable)(
  "an existing export with the same name is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const exportName = name("otlp-adopt");
      const outside = yield* sdk(
        Cloud.createOtlp({
          ...team,
          name: exportName,
          endpoint: ENDPOINT,
          resourceTypes: ["server"],
          status: "paused",
        } as Cloud.CreateOtlpRequest),
      );
      const id = String(outside.id);
      const adopted = yield* stack.deploy(
        BetterStack.Cloud.Otlp("Metrics", {
          ...team,
          name: exportName,
          endpoint: `${ENDPOINT}/adopted`,
          resourceTypes: ["server"],
          status: "paused",
        }),
      );
      expect(adopted.id).toEqual(id);
      expect((yield* getOtlp(id))?.endpoint).toEqual(`${ENDPOINT}/adopted`);
      yield* stack.destroy();
      expect(yield* getOtlp(id)).toBeUndefined();
    }),
  options,
);

run(
  "a rejected create fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The endpoint must be https; the manual spec has no format, so steer the mock.
      if (mode === "offline") mock.failNext({ operationId: "create_otlp" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.Otlp("Bad", {
            ...team,
            name: name("otlp-bad"),
            endpoint: "http://otlp.example.com",
            resourceTypes: ["server"],
            status: "paused",
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

/**
 * The JSDoc examples of `Otlp`, verbatim, so they type-check. They omit
 * `teamId` (the live API takes the token's team), which the offline mock
 * requires, so they are compiled here and exercised above with `...team`.
 */
export const documented = Effect.gen(function* () {
  const otlp = yield* BetterStack.Cloud.Otlp("metrics", {
    endpoint: "https://otlp.example.com",
    resourceTypes: ["server"],
    headers: { Authorization: Redacted.make(`Bearer ${process.env.OTLP_TOKEN}`) },
  });
  yield* BetterStack.Cloud.Otlp("metrics-delta", {
    name: "metrics-delta",
    endpoint: "https://otlp.example.com",
    resourceTypes: ["server"],
    temporality: "delta",
    status: "paused",
  });
  const existing = BetterStack.Cloud.Otlp.lookup({ id: "42" });
  return { otlp, existing };
});
