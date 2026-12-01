import { promises as dns } from "node:dns";
/**
 * Shared machinery of the resumable managed-SQL live suites
 * (`Postgres.live.test.ts`, `MySQL.live.test.ts`): ONE instance per engine,
 * taken through every phase on a DURABLE scratch stack that only the
 * `destroy` phase destroys, so a fixable failure late in the run does not
 * cost a new (billed) instance.
 *
 * - {@link guardPlan}: every phase after `base` refuses, before deploying, a
 *   plan that creates, replaces or deletes the instance.
 * - facts (ids, names; never a secret) in `.alchemy/live/sql-<engine>-<stage>.json`,
 *   a tombstone once destroyed (`base` refuses after it: a second create is a
 *   second bill).
 * - {@link statusTimeline}: polls the instance's status in the background
 *   while a deploy waits, to record what the API goes through.
 * - {@link migrationsDirFor}: the migrations directory, written per phase
 *   (same path every phase, so a new file is a new migration, not a new dir).
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type * as Plan from "alchemy/Plan";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";

/** Thrown before anything is applied when a phase would spend (or lose) the instance. */
export class GuardRefused extends Error {
  readonly _tag = "GuardRefused";
}

/** The resource nodes of a plan of the given type, as `{ fqn, action }`. */
export const actionsOf = (plan: Plan.Plan, type?: string) => {
  const nodes = [
    ...Object.entries(plan.resources),
    ...Object.entries(plan.deletions as Record<string, Plan.Delete | undefined>),
  ];
  return nodes.flatMap(([fqn, node]) => {
    if (node === undefined) return [];
    const nodeType =
      (node.resource as { Type?: string } | undefined)?.Type ??
      (node.state as { resourceType?: string } | undefined)?.resourceType;
    return type === undefined || nodeType === type
      ? [{ fqn, type: nodeType, action: node.action as string }]
      : [];
  });
};

/** Refuse a plan that creates (unless allowed), replaces or deletes an instance of `type`. */
export const guardPlan = (plan: Plan.Plan, type: string, phase: string, allowCreate: boolean) =>
  Effect.suspend(() => {
    const actions = actionsOf(plan, type);
    const bad = actions.filter(
      (a) =>
        a.action !== "noop" && a.action !== "update" && !(a.action === "create" && allowCreate),
    );
    if (bad.length > 0) {
      return Effect.fail(
        new GuardRefused(
          `phase '${phase}' refused before deploying: its plan would ${bad
            .map((a) => `${a.action} ${a.fqn}`)
            .join(", ")}. Each instance create is billed; nothing was changed.`,
        ),
      );
    }
    return Effect.succeed(actions);
  });

// ---------------------------------------------------------------------------
// Facts and tombstone
// ---------------------------------------------------------------------------

export const factsFileFor = (engine: string, stage: string) =>
  join(process.cwd(), ".alchemy", "live", `sql-${engine}-${stage}.json`);
export const tombstoneFor = (factsFile: string) => factsFile.replace(/\.json$/, ".destroyed.json");

export const readJson = <T>(file: string): T | undefined =>
  existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : undefined;

export const writeJson = (file: string, value: unknown) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};

export const appendLog = (file: string, line: string) => {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${line}\n`);
};

export const removeFile = (file: string) => rmSync(file, { force: true });

// ---------------------------------------------------------------------------
// Migrations directory
// ---------------------------------------------------------------------------

/** The suite's migrations directory (one per engine and stage), with exactly `files`. */
export const migrationsDirFor = (
  engine: string,
  stage: string,
  files: Record<string, string>,
): string => {
  const dir = join(process.cwd(), ".alchemy", "live", `sql-${engine}-${stage}-migrations`);
  mkdirSync(dir, { recursive: true });
  for (const [file, sql] of Object.entries(files)) {
    const path = join(dir, file);
    // Never rewrite an applied file (that is RewrittenMigrationHistoryError by design).
    if (!existsSync(path) || readFileSync(path, "utf8") !== sql) writeFileSync(path, sql);
  }
  return dir;
};

// ---------------------------------------------------------------------------
// Status timeline
// ---------------------------------------------------------------------------

export interface Transition {
  readonly atSeconds: number;
  readonly status: string;
}

/**
 * Run `effect` while polling `poll` every `interval`, recording each status
 * change with the seconds since start. Returns the effect's result and the
 * timeline; a failed poll records `error:<tag>` and keeps polling.
 */
export const statusTimeline = <A, E, R, R2>(
  poll: Effect.Effect<string | undefined, unknown, R2>,
  effect: Effect.Effect<A, E, R>,
  interval = "5 seconds" as const,
) =>
  Effect.gen(function* () {
    const started = Date.now();
    const seen = yield* Ref.make<Array<Transition>>([]);
    const record = Effect.gen(function* () {
      const status = yield* poll.pipe(
        Effect.catch((error) =>
          Effect.succeed(`error:${(error as { _tag?: string })._tag ?? "unknown"}`),
        ),
      );
      const label = status ?? "absent";
      yield* Ref.update(seen, (list) =>
        list.at(-1)?.status === label
          ? list
          : [...list, { atSeconds: Math.round((Date.now() - started) / 1000), status: label }],
      );
    });
    const fiber = yield* Effect.forkChild(
      record.pipe(Effect.repeat(Schedule.spaced(interval)), Effect.ignore),
    );
    const result = yield* effect.pipe(
      Effect.ensuring(Effect.andThen(Effect.ignore(record), Fiber.interrupt(fiber))),
    );
    return {
      result,
      timeline: yield* Ref.get(seen),
      seconds: Math.round((Date.now() - started) / 1000),
    };
  });

// ---------------------------------------------------------------------------
// The deploying machine
// ---------------------------------------------------------------------------

/**
 * The deploying machine's public addresses, from `DEPLOYER_CIDRS`
 * (comma-separated, e.g. `203.0.113.7/32,2001:db8::1/128`): the firewall
 * rule that lets the migrations and the checks reach the public endpoint.
 */
export const deployerCidrs = (): Array<string> => {
  const raw = process.env.DEPLOYER_CIDRS ?? "";
  const cidrs = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (cidrs.length === 0) {
    throw new Error(
      "DEPLOYER_CIDRS is required for the SQL live suites (this machine's public IPv4/IPv6 as CIDRs)",
    );
  }
  return cidrs;
};

/** `true` when `error` (a driver error) is an authentication failure. */
export const isAuthFailure = (error: unknown): boolean => {
  const e = error as { code?: unknown; errno?: unknown; message?: unknown };
  // Postgres 28P01 invalid_password; MySQL ER_ACCESS_DENIED_ERROR (1045).
  return e?.code === "28P01" || e?.code === "ER_ACCESS_DENIED_ERROR" || e?.errno === 1045;
};

/**
 * The IP to dial instead of `hostname` while it doesn't resolve here (a new
 * instance's public name lags its `running` status, and the local resolver
 * then caches the negative answer for up to 30 minutes), else `undefined`.
 */
export const dialAddress = async (
  hostname: string,
  endpoint: { readonly publicIps?: ReadonlyArray<{ readonly ip?: string }> } | undefined,
): Promise<string | undefined> => {
  const ips = (endpoint?.publicIps ?? []).flatMap((p) => (p.ip ? [p.ip] : []));
  try {
    await dns.lookup(hostname);
    return undefined;
  } catch {
    return ips.find((ip) => !ip.includes(":")) ?? ips[0];
  }
};
