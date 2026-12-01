/**
 * THE live server suite, all in one body: the project's whole live server
 * budget is ONE `AM1` server creation, spent by the coordinator only
 * (`BETTERSTACK_TEST_CLOUD_SERVER=1`). Everything that needs a real server
 * runs on that one server: `Cloud.Server`, `Cloud.Volume`,
 * `Cloud.ServerPrivateIp`, `Cloud.Service` (an HTTP and a background Service,
 * redeployed with new code and env, a volume mount) and
 * `Cloud.Website.StaticSite`.
 *
 * Prefer `SharedServer.resumable.live.test.ts` for the first run: it runs the
 * SAME phases one invocation at a time and never destroys on failure, so a
 * fixable failure doesn't cost a second server. This file destroys at the end
 * and, through the harness, after a failure too.
 *
 * Only in-place changes run here, none of which creates a second server or
 * changes the bill. Never a replacement, never a rescale, never `annual`.
 *
 * ```sh
 * BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
 * BETTERSTACK_TEST_CLOUD=1 BETTERSTACK_TEST_CLOUD_SERVER=1 \
 * bun run test:live test/Cloud/live/SharedServer.live.test.ts --stage live_shared_server
 * ```
 */
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { WaitBudgets } from "../../../src/internal/budget.ts";
import { enabled, mode, providers, sdk } from "../../support/index.ts";
import {
  checkBase,
  checkChanged,
  checkDestroyed,
  checkRestored,
  checkServicesRemoved,
  checkWebsite,
  LIVE_BUDGETS,
  liveProbe,
  phaseStack,
  siteDirFor,
  type CheckContext,
} from "./shared.ts";

const { test } = Test.make({
  providers: providers().pipe(Layer.provide(Layer.succeed(WaitBudgets, LIVE_BUDGETS))),
});

const ctx: CheckContext = { sdk, probe: liveProbe };

test.provider.skipIf(!(mode === "live" && enabled.cloudServer))(
  "one AM1 server: create, SSH, in-place changes only, destroy",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const meta = { stack: stack.name, stage: stack.stage };

      const base = yield* stack.deploy(phaseStack.base());
      const facts = yield* checkBase(ctx, base, meta);

      yield* checkChanged(ctx, yield* stack.deploy(phaseStack.changed()), facts);
      yield* checkRestored(ctx, yield* stack.deploy(phaseStack.restored()), facts);
      yield* checkServicesRemoved(
        ctx,
        yield* stack.deploy(phaseStack["services-removed"]()),
        facts,
      );
      yield* checkWebsite(
        ctx,
        yield* stack.deploy(phaseStack.website(siteDirFor(stack.stage))),
        facts,
      );

      yield* stack.destroy();
      yield* checkDestroyed(ctx, facts);
    }),
  {
    tags: ["provider:betterstack:cloud", "live"],
    // One server boot (minutes), SSH, a few attach/detach waits, a delete.
    timeout: 45 * 60_000,
  },
);
