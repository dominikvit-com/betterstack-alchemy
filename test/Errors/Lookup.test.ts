/**
 * The lookup audit for every Errors resource (offline only): each row seeds
 * an object (and its parent) in the mock, looks it up through the
 * resource's provider by its key (with parent ids), and misses.
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import { mock, mode, providers } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const options = { tags: ["provider:betterstack:errors", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(mode !== "offline");

const API = "errors" as const;

interface Parent {
  readonly seed: string;
  /** The mock's path variable for the parent. */
  readonly param: string;
  /** The lookup member that names the parent. */
  readonly prop: string;
  readonly attrs?: Record<string, unknown>;
}

interface Row {
  readonly resource: any;
  readonly seed: string;
  readonly attrs?: Record<string, unknown>;
  readonly parent?: Parent;
  /** Lookup props for the seeded object (default `{ ...parent, id }`). */
  readonly byKey?: (id: string, parentId: string | undefined) => Record<string, unknown>;
  /** The same props pointing at nothing. */
  readonly miss?: (id: string, parentId: string | undefined) => Record<string, unknown>;
  /** What the found attributes must carry: `[member, expected value]` (default `["id", id]`). */
  readonly expect?: (id: string, parentId: string | undefined) => readonly [string, string];
}

const rows: ReadonlyArray<Row> = [
  {
    resource: BetterStack.Errors.Application,
    seed: "Errors.Application",
    attrs: { name: "lookup-app", platform: "javascript" },
  },
  {
    resource: BetterStack.Errors.ApplicationGroup,
    seed: "Errors.ApplicationGroup",
    attrs: { name: "lookup-ag" },
  },
  {
    resource: BetterStack.Errors.JiraIntegration,
    seed: "Errors.JiraIntegration",
    attrs: { name: "lookup-jira" },
  },
  {
    resource: BetterStack.Errors.LinearIntegration,
    seed: "Errors.LinearIntegration",
    attrs: { name: "lookup-linear" },
  },
  {
    resource: BetterStack.Errors.MicrosoftTeamsIntegration,
    seed: "Errors.MicrosoftTeamsIntegration",
    attrs: { name: "lookup-teams" },
  },
  {
    resource: BetterStack.Errors.Release,
    seed: "Errors.Release",
    attrs: { version: "1.2.3", application_id: "1" },
  },
  {
    resource: BetterStack.Errors.SlackIntegration,
    seed: "Errors.SlackIntegration",
    attrs: { slack_channel_name: "errors" },
  },
];

for (const row of rows) {
  run(
    `${row.resource?.Type ?? row.seed}.lookup: by key, and a miss`,
    () =>
      Effect.gen(function* () {
        expect(row.resource).toBeDefined();
        const parentId =
          row.parent === undefined
            ? undefined
            : mock.seed(API, row.parent.seed, row.parent.attrs ?? {}).id;
        const scope = row.parent === undefined ? {} : { [row.parent.param]: parentId! };
        const { id } = mock.seed(API, row.seed, row.attrs ?? {}, { scope });
        const parentProps = row.parent === undefined ? {} : { [row.parent.prop]: parentId };
        const keyProps = row.byKey ? row.byKey(id, parentId) : { ...parentProps, id };
        const [member, expected] = row.expect ? row.expect(id, parentId) : (["id", id] as const);

        const provider: any = yield* Provider.findProvider(row.resource);
        expect(typeof provider.lookup).toEqual("function");
        const found = yield* provider.lookup(keyProps);
        expect(found === undefined ? undefined : String(found[member])).toEqual(expected);
        const missProps = row.miss ? row.miss(id, parentId) : { ...parentProps, id: "999999999" };
        expect(yield* provider.lookup(missProps)).toBeUndefined();
      }),
    options,
  );
}

/**
 * A natural-key lookup: `attrs(value)` seeds an object whose natural key is
 * `value`, `props(value)` looks it up. Each case finds the one object, misses,
 * and fails with `AmbiguousLookup` when two objects share the key.
 */
interface Natural {
  readonly resource: any;
  readonly seed: string;
  readonly label: string;
  readonly attrs: (value: string) => Record<string, unknown>;
  readonly props: (value: string) => Record<string, unknown>;
}

const naturals: ReadonlyArray<Natural> = [
  {
    resource: BetterStack.Errors.Application,
    seed: "Errors.Application",
    label: "name",
    attrs: (value) => ({ name: value, platform: "javascript" }),
    props: (value) => ({ name: value }),
  },
  {
    resource: BetterStack.Errors.ApplicationGroup,
    seed: "Errors.ApplicationGroup",
    label: "name",
    attrs: (value) => ({ name: value }),
    props: (value) => ({ name: value }),
  },
  {
    resource: BetterStack.Errors.Release,
    seed: "Errors.Release",
    label: "applicationId + version",
    attrs: (value) => ({ version: value, application_id: "8801" }),
    props: (value) => ({ applicationId: "8801", version: value }),
  },
];

for (const natural of naturals) {
  const type: string = natural.resource.Type;
  const value = (suffix: string) => `lookup-nat-${type.split(".").at(-1)!.toLowerCase()}-${suffix}`;
  run(
    `${type}.lookup by ${natural.label}: found, a miss, and AmbiguousLookup`,
    () =>
      Effect.gen(function* () {
        const { id } = mock.seed(API, natural.seed, natural.attrs(value("one")));
        mock.seed(API, natural.seed, natural.attrs(value("two")));
        mock.seed(API, natural.seed, natural.attrs(value("two")));
        const provider: any = yield* Provider.findProvider(natural.resource);
        const lookup = (suffix: string) =>
          provider.lookup(natural.props(value(suffix))) as Effect.Effect<any, { _tag: string }>;

        const found = yield* lookup("one");
        expect(found === undefined ? undefined : String(found.id)).toEqual(id);
        expect(yield* lookup("none")).toBeUndefined();
        const error = yield* Effect.flip(lookup("two"));
        expect(error._tag).toEqual("AmbiguousLookup");
      }),
    options,
  );
}

run(
  "BetterStack.Errors.Release.lookup by applicationId + version: another application's release never matches",
  () =>
    Effect.gen(function* () {
      mock.seed(API, "Errors.Release", { version: "lookup-nat-release-x", application_id: "8802" });
      const provider: any = yield* Provider.findProvider(BetterStack.Errors.Release);
      expect(
        yield* provider.lookup({ applicationId: "8803", version: "lookup-nat-release-x" }),
      ).toBeUndefined();
    }),
  options,
);
