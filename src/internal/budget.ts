/**
 * Time budgets for the waits of hand-written Cloud providers (`Server`,
 * `Volume`): how long a create, an action or a delete may take, and how
 * often it is polled. Each provider passes defaults that match the live API
 * (minutes for a server); a {@link WaitBudgets} layer overrides them, which
 * offline tests use to poll the mock every few milliseconds and to force a
 * {@link WaitTimeout} with a tiny budget.
 *
 * ```ts
 * BetterStack.providers().pipe(
 *   Layer.provide(Layer.succeed(WaitBudgets, { "*": { timeout: "5 seconds", interval: "5 millis" } })),
 * );
 * ```
 *
 * The provider reads the reference once, when its layer is built.
 */
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

/** The budget of one wait. */
export interface WaitBudget {
  /** Total time budget. */
  readonly timeout: Duration.Input;
  /** Delay between polls. */
  readonly interval: Duration.Input;
}

/**
 * Overrides keyed `"<resource type>:<phase>"` (`"BetterStack.Cloud.Server:create"`),
 * `"<resource type>"`, or `"*"`; the most specific wins, member by member.
 */
export type WaitBudgets = { readonly [key: string]: Partial<WaitBudget> | undefined };

/** Wait-budget overrides. Empty by default: every provider uses its own defaults. */
export const WaitBudgets = Context.Reference<WaitBudgets>("betterstack-alchemy/WaitBudgets", {
  defaultValue: () => ({}),
});

/** A resolver for one resource type: `phase` + defaults → the effective budget. */
export type BudgetOf = (phase: string, defaults: WaitBudget) => WaitBudget;

/** Read the overrides (at layer build) and return the resolver for `resourceType`. */
export const budgetsFor = (resourceType: string): Effect.Effect<BudgetOf> =>
  Effect.gen(function* () {
    const overrides = yield* WaitBudgets;
    return (phase: string, defaults: WaitBudget): WaitBudget => ({
      ...defaults,
      ...overrides["*"],
      ...overrides[resourceType],
      ...overrides[`${resourceType}:${phase}`],
    });
  });

/**
 * Only an override given for `phase` itself (`"<resource type>:<phase>"`, else
 * `"*:<phase>"`), never the blanket `"<resource type>"` / `"*"` ones: for opt-in
 * phases whose default is "don't wait at all".
 */
export const explicitBudgetFor = (
  resourceType: string,
  phase: string,
): Effect.Effect<WaitBudget | undefined> =>
  Effect.map(WaitBudgets, (overrides) => {
    const own = { ...overrides[`*:${phase}`], ...overrides[`${resourceType}:${phase}`] };
    return own.timeout === undefined
      ? undefined
      : { timeout: own.timeout, interval: own.interval ?? "1 second" };
  });
