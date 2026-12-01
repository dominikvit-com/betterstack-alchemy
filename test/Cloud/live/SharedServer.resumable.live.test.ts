/**
 * THE live server, one phase per invocation, resumable: the project's live
 * budget is ONE server creation, so a phase that fails for a fixable reason
 * must not destroy it. Each invocation runs the phase named by
 * `BETTERSTACK_TEST_SERVER_PHASE` against a DURABLE scratch stack (state in
 * `.alchemy/state/Cloud-live-SharedServer.resumable.live-shared-server/<stage>`)
 * that is never destroyed when a phase ends or fails — only the `destroy`
 * phase destroys. Fix the code, re-run the same phase on the same server.
 *
 * Run in this order, always with the SAME `ALCHEMY_TEST_STAGE` (state and the
 * facts file are keyed by it; `test:live` prefixes it with `live_`):
 *
 * ```sh
 * export BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
 *   BETTERSTACK_TEST_CLOUD=1 BETTERSTACK_TEST_CLOUD_SERVER=1 ALCHEMY_TEST_STAGE=shared
 * for phase in base changed restored services-removed website destroy; do
 *   BETTERSTACK_TEST_SERVER_PHASE=$phase bun run test:live \
 *     test/Cloud/live/SharedServer.resumable.live.test.ts || break
 * done
 * BETTERSTACK_TEST_SERVER_PHASE=status bun run test:live test/Cloud/live/SharedServer.resumable.live.test.ts
 * ```
 *
 * Guard rails (see `shared.ts` `runPhase`): every phase after `base` plans
 * first and refuses, before deploying, a plan that creates, replaces or
 * deletes a `BetterStack.Cloud.Server`, and refuses when state doesn't hold
 * the server `base` recorded; `base` refuses when the account already holds a
 * server its state doesn't, when the recorded server and state disagree, and
 * after `destroy` spent this stage's server (a tombstone file). Cross-phase
 * facts (ids, names, unit names, the v1 code hash — never a key or token) are
 * in `.alchemy/live/shared-server-<stage>.json`.
 *
 * Skipped unless live, `BETTERSTACK_TEST_CLOUD_SERVER=1` AND the phase
 * variable is set, so neither the offline suite nor a plain live run can
 * start it. The mechanics are proven offline by
 * `SharedServer.resumable.offline.test.ts`.
 */
import { currentFile } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Core from "@alchemy.run/test/Core";
import * as Layer from "effect/Layer";
import { WaitBudgets } from "../../../src/internal/budget.ts";
import { enabled, mode, providers, sdk } from "../../support/index.ts";
import {
  factsFileFor,
  LIVE_BUDGETS,
  liveProbe,
  phaseProgram,
  RESUMABLE_PHASES,
  siteDirFor,
  type PhaseContext,
  type ResumablePhase,
} from "./shared.ts";

const requested = process.env.BETTERSTACK_TEST_SERVER_PHASE;
const phase = RESUMABLE_PHASES.find((p) => p === requested) as ResumablePhase | undefined;
if (requested !== undefined && requested !== "" && phase === undefined) {
  throw new Error(
    `BETTERSTACK_TEST_SERVER_PHASE=${requested} is not one of ${RESUMABLE_PHASES.join(", ")}`,
  );
}
const active = mode === "live" && enabled.cloudServer && phase !== undefined;

const options: Core.MakeOptions = {
  providers: providers().pipe(Layer.provide(Layer.succeed(WaitBudgets, LIVE_BUDGETS))),
};
// Durable and file-namespaced, like `test.provider`'s scratch, under a fixed name.
const scratch = Core.scratchStack(options, "shared-server", currentFile());
const { test } = Test.make({ ...options, state: scratch.state });

const ctx: PhaseContext = {
  scratch,
  sdk,
  probe: liveProbe,
  factsFile: factsFileFor(scratch.stage),
  siteDir: () => siteDirFor(scratch.stage),
};

/** Minutes, not the 2-minute default: `base` boots a server, waits for cloud-init, installs Node, deploys two Services. */
const TIMEOUT: Record<ResumablePhase, number> = {
  base: 40 * 60_000,
  changed: 25 * 60_000,
  restored: 25 * 60_000,
  "services-removed": 15 * 60_000,
  website: 15 * 60_000,
  destroy: 30 * 60_000,
  status: 5 * 60_000,
};

test.skipIf(!active)(
  `shared server phase: ${phase ?? "(BETTERSTACK_TEST_SERVER_PHASE unset)"}`,
  phaseProgram(phase ?? "status", ctx, options),
  {
    tags: ["provider:betterstack:cloud", "live"],
    timeout: TIMEOUT[phase ?? "status"],
  },
);
