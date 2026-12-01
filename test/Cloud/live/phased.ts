/**
 * A small resumable phase runner for the billable live suites
 * (`Networking.live.test.ts`, `ServerChanges.live.test.ts`,
 * `ServerPool.live.test.ts`): one phase per invocation against a DURABLE
 * scratch stack (never destroyed when a phase fails; only the `destroy`
 * phase destroys), so a fixable failure doesn't pay for a second server.
 *
 * Guard rail: a spend ledger per stage (`.alchemy/live/billable-ledger-<stage>.json`)
 * shared by the three suites. Every phase plans first; the plan's billable
 * creates (a create or replace of a server, load balancer, reserved IP or
 * volume; a server pool's servers, declared by the phase) are added to the
 * ledger BEFORE the deploy, and a plan that would take the ledger over the
 * caps below is refused before anything is changed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type * as Core from "@alchemy.run/test/Core";
import type * as Plan from "alchemy/Plan";
import * as Effect from "effect/Effect";

/** The spend caps (the owner's brief for this round). */
export const CAPS = {
  "BetterStack.Cloud.Server": 7,
  "BetterStack.Cloud.LoadBalancer": 2,
  "BetterStack.Cloud.ReservedIp": 1,
  "BetterStack.Cloud.Volume": 4,
} as const;

export type Billable = keyof typeof CAPS;
export type Ledger = Record<Billable, number> & { readonly log: Array<string> };

/** A guard rail stopped a phase before it changed anything. */
export class SpendRefused extends Error {
  readonly _tag = "SpendRefused";
}

export const ledgerFileFor = (stage: string) =>
  join(process.cwd(), ".alchemy", "live", `billable-ledger-${stage}.json`);

const readLedger = (file: string): Ledger =>
  existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as Ledger)
    : {
        "BetterStack.Cloud.Server": 0,
        "BetterStack.Cloud.LoadBalancer": 0,
        "BetterStack.Cloud.ReservedIp": 0,
        "BetterStack.Cloud.Volume": 0,
        log: [],
      };

export const writeJson = (file: string, value: unknown) => {
  mkdirSync(dirname(file), { recursive: true });
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (/PRIVATE KEY/.test(text)) throw new Error(`refusing to write a secret to ${file}`);
  writeFileSync(file, text);
};

export const readJson = <A>(file: string): A | undefined =>
  existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as A) : undefined;

/** Every node of a plan with its resource type and action. */
export const planActions = (plan: Plan.Plan) =>
  [
    ...Object.entries(plan.resources),
    ...Object.entries(plan.deletions as Record<string, Plan.Delete | undefined>),
  ].flatMap(([fqn, node]) => {
    if (node === undefined) return [];
    const type =
      (node.resource as { Type?: string } | undefined)?.Type ??
      (node.state as { resourceType?: string } | undefined)?.resourceType;
    return [{ fqn, type: type ?? "?", action: node.action as string }];
  });

/**
 * Plan, check the plan against the ledger, record the creates, deploy.
 * `extraServers`: servers the deploy makes outside the plan's server nodes
 * (a server pool's warm servers).
 */
export const guardedDeploy = <A, E, R>(
  scratch: Core.ScratchStack,
  phase: string,
  stack: Effect.Effect<A, E, R>,
  options: { readonly extraServers?: number } = {},
) =>
  Effect.gen(function* () {
    const plan = (yield* scratch.plan(stack)) as Plan.Plan;
    const actions = planActions(plan);
    const file = ledgerFileFor(scratch.stage);
    const ledger = readLedger(file);
    const wanted: Record<Billable, number> = {
      "BetterStack.Cloud.Server": options.extraServers ?? 0,
      "BetterStack.Cloud.LoadBalancer": 0,
      "BetterStack.Cloud.ReservedIp": 0,
      "BetterStack.Cloud.Volume": 0,
    };
    for (const a of actions) {
      if (a.type in CAPS && (a.action === "create" || a.action === "replace")) {
        wanted[a.type as Billable] += 1;
      }
    }
    const over = (Object.keys(CAPS) as Array<Billable>).filter(
      (type) => ledger[type] + wanted[type] > CAPS[type],
    );
    const summary = actions
      .filter((a) => a.action !== "noop")
      .map((a) => `${a.fqn}(${a.type.replace("BetterStack.Cloud.", "")}) ${a.action}`)
      .join(", ");
    if (over.length > 0) {
      return yield* Effect.fail(
        new SpendRefused(
          `[${phase}] refused before deploying: the plan (${summary}) would take ${over
            .map((t) => `${t} to ${ledger[t] + wanted[t]} (cap ${CAPS[t]})`)
            .join(", ")}. Nothing was changed.`,
        ),
      );
    }
    const next: Ledger = { ...ledger, log: [...ledger.log] };
    for (const type of Object.keys(CAPS) as Array<Billable>) next[type] += wanted[type];
    if (Object.values(wanted).some((n) => n > 0)) {
      next.log.push(`${new Date().toISOString()} ${phase}: ${JSON.stringify(wanted)}`);
      writeJson(file, next);
    }
    yield* Effect.logInfo(
      `[${phase}] plan: ${summary || "all noop"}; ledger now ${JSON.stringify(next)}`,
    );
    const deployed = yield* scratch.deploy(stack);
    return { deployed, actions };
  });

/** Read the phase name from an env var, failing loudly on a typo. */
export const phaseFromEnv = <P extends string>(variable: string, phases: ReadonlyArray<P>) => {
  const requested = process.env[variable];
  const phase = phases.find((p) => p === requested);
  if (requested !== undefined && requested !== "" && phase === undefined) {
    throw new Error(`${variable}=${requested} is not one of ${phases.join(", ")}`);
  }
  return phase;
};

/** Poll `read` every `everyMs` and record each change of `pick(result)` with its time, until interrupted. */
export const recordTransitions = <A, E>(
  read: Effect.Effect<A, E>,
  pick: (a: A) => string,
  into: Array<string>,
  everyMs = 3_000,
) =>
  Effect.gen(function* () {
    const started = Date.now();
    let last: string | undefined;
    while (true) {
      const value = yield* read.pipe(
        Effect.map(pick),
        Effect.catch((e) => Effect.succeed(`error:${(e as { _tag?: string })._tag ?? String(e)}`)),
      );
      if (value !== last) {
        into.push(`+${Math.round((Date.now() - started) / 1000)}s ${value}`);
        last = value;
      }
      yield* Effect.sleep(everyMs);
    }
  });
