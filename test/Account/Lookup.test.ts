/**
 * The lookup audit for every Account resource (offline only): each row seeds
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
const options = { tags: ["provider:betterstack:account", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(mode !== "offline");

const API = "account" as const;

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
  { resource: BetterStack.Account.Team, seed: "Account.Team", attrs: { name: "Lookup team" } },
  {
    // A membership is keyed by the member's e-mail address.
    resource: BetterStack.Account.TeamMember,
    seed: "Account.TeamMember",
    attrs: { email: "lookup@example.com", role: "responder" },
    byKey: () => ({ email: "lookup@example.com" }),
    miss: () => ({ email: "nobody@example.com" }),
    expect: () => ["email", "lookup@example.com"],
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
