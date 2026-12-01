/**
 * `expectNoop` can fail: a changed program plans an update, and the failure
 * names the node.
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as BetterStack from "../../src/index.ts";
import { mode, name, providers } from "./index.ts";
import { expectNoop } from "./table.ts";

const { test } = Test.make({ providers: providers() });

test.provider.skipIf(mode !== "offline")(
  "expectNoop passes an unchanged plan and fails, naming the node, on a changed one",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const program = (paused: boolean) =>
        BetterStack.Incidents.MonitorGroup("Group", { name: name("table-noop-group"), paused });
      yield* stack.deploy(program(false));
      yield* expectNoop(stack, program(false));
      const exit = yield* Effect.exit(expectNoop(stack, program(true)));
      expect(Exit.isFailure(exit)).toEqual(true);
      if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("Group: update");
      yield* stack.destroy();
    }),
  { tags: ["unit", "provider:betterstack:support"], timeout: 60_000 },
);
