/**
 * The resumable machinery of the managed data-engine live suites
 * (`Valkey.live.test.ts`, `ClickHouse.live.test.ts`, `Kafka.live.test.ts`).
 *
 * Each suite runs ONE phase per invocation (`BETTERSTACK_TEST_DATA_PHASE`)
 * against a DURABLE scratch stack (state in `.alchemy/state/<file>-<engine>/<stage>`)
 * that only the `destroy` phase destroys, so a fixable failure late in a run
 * doesn't cost a new instance: fix the code, re-run the same phase.
 *
 * ```sh
 * export BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
 *   BETTERSTACK_TEST_CLOUD=1 BETTERSTACK_TEST_CLOUD_BILLABLE=1 ALCHEMY_TEST_STAGE=data
 * for phase in base noop update lookup drift rotate destroy; do
 *   BETTERSTACK_TEST_DATA_PHASE=$phase bun run test:live test/Cloud/live/Valkey.live.test.ts || break
 * done
 * BETTERSTACK_TEST_DATA_PHASE=status bun run test:live test/Cloud/live/Valkey.live.test.ts
 * ```
 *
 * Guard rails: every deploy plans first and refuses, before anything is
 * applied, a plan that creates, replaces or deletes the engine's instance,
 * except the create `base` makes when state holds no instance. That create is
 * counted in a ledger (`.alchemy/live/data-<engine>-<stage>-creates.json`,
 * written BEFORE the deploy, so a failed create counts too) and refused once
 * the ledger holds {@link MAX_CREATES}. `base` also refuses when the account
 * already holds a live instance with the suite's name that state doesn't.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as tls from "node:tls";
import type * as Core from "@alchemy.run/test/Core";
import type * as Plan from "alchemy/Plan";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import { stateSummary } from "./shared.ts";

export const DATA_PHASES = [
  "base",
  "noop",
  "update",
  "lookup",
  "drift",
  "rotate",
  "restore",
  "rescale",
  "destroy",
  "status",
] as const;
export type DataPhase = (typeof DATA_PHASES)[number];

/** The phase this invocation runs, from `BETTERSTACK_TEST_DATA_PHASE` (unknown values throw). */
export const requestedPhase = (): DataPhase | undefined => {
  const requested = process.env.BETTERSTACK_TEST_DATA_PHASE;
  if (requested === undefined || requested === "") return undefined;
  const phase = DATA_PHASES.find((p) => p === requested);
  if (phase === undefined) {
    throw new Error(
      `BETTERSTACK_TEST_DATA_PHASE=${requested} is not one of ${DATA_PHASES.join(", ")}`,
    );
  }
  return phase;
};

/** Minutes per phase: `base` provisions an instance, `destroy` waits until it is gone. */
export const PHASE_TIMEOUT: Record<DataPhase, number> = {
  base: 45 * 60_000,
  noop: 10 * 60_000,
  update: 30 * 60_000,
  lookup: 5 * 60_000,
  drift: 20 * 60_000,
  rotate: 10 * 60_000,
  restore: 50 * 60_000,
  rescale: 30 * 60_000,
  destroy: 30 * 60_000,
  status: 5 * 60_000,
};

/**
 * At most this many instance creates per engine and stage (the owner's cap for the round);
 * `BETTERSTACK_TEST_DATA_MAX_CREATES` raises it only when a brief allows more.
 */
export const MAX_CREATES = Number(process.env.BETTERSTACK_TEST_DATA_MAX_CREATES || 2);

export class GuardRefused extends Error {}

export interface DataContext {
  readonly scratch: Core.ScratchStack;
  /** `valkey`, `clickhouse`, `kafka`: names the ledger. */
  readonly engine: string;
  /** `BetterStack.Cloud.Valkey`, …: the billable resource type the guard counts. */
  readonly instanceType: string;
  /** The live instances of the engine in the account (`id`, `name`, `status`). */
  readonly instances: Effect.Effect<ReadonlyArray<{ id: string; name: string; status: string }>>;
}

// ---------------------------------------------------------------------------
// The create ledger
// ---------------------------------------------------------------------------

interface Ledger {
  readonly creates: ReadonlyArray<{ readonly at: string; readonly phase: string }>;
}

export const ledgerFileFor = (engine: string, stage: string) =>
  join(process.cwd(), ".alchemy", "live", `data-${engine}-${stage}-creates.json`);

export const readLedger = (file: string): Ledger =>
  existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Ledger) : { creates: [] };

export const recordCreate = (file: string, phase: string) => {
  const ledger = readLedger(file);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({ creates: [...ledger.creates, { at: new Date().toISOString(), phase }] }, null, 2)}\n`,
  );
};

// ---------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------

/** Every node of a plan as `{ fqn, type, action }` (deletions included). */
export const planNodes = (plan: Plan.Plan) =>
  [
    ...Object.entries(plan.resources),
    ...Object.entries(plan.deletions as Record<string, Plan.Delete | undefined>),
  ].flatMap(([fqn, node]) =>
    node === undefined
      ? []
      : [
          {
            fqn,
            type:
              (node.resource as { Type?: string } | undefined)?.Type ??
              (node.state as { resourceType?: string } | undefined)?.resourceType,
            action: node.action as string,
          },
        ],
  );

/** The instance row state holds (with an id: a refused create leaves a row without one). */
export const instanceInState = (ctx: DataContext) =>
  stateSummary(ctx.scratch).pipe(
    Effect.map((rows) =>
      rows.find((row) => row.type === ctx.instanceType && row.id !== undefined && row.id !== null),
    ),
  );

/**
 * Plan, refuse a plan that would create/replace/delete the instance (unless
 * `allowCreate` and the ledger has room: then record the create), deploy.
 * Returns the deployed output and the plan's actions.
 */
export const guardedDeploy = <A, E, R>(
  ctx: DataContext,
  phase: string,
  stack: Effect.Effect<A, E, R>,
  allowCreate = false,
) =>
  Effect.gen(function* () {
    const plan = (yield* ctx.scratch.plan(stack)) as Plan.Plan;
    const nodes = planNodes(plan);
    const instanceNodes = nodes.filter((n) => n.type === ctx.instanceType);
    const bad = instanceNodes.filter(
      (n) =>
        n.action !== "noop" && n.action !== "update" && !(n.action === "create" && allowCreate),
    );
    const creates = instanceNodes.filter((n) => n.action === "create").length;
    if (bad.length > 0 || creates > 1) {
      return yield* Effect.fail(
        new GuardRefused(
          `[${ctx.engine}:${phase}] refused before deploying: the plan would ${instanceNodes
            .map((n) => `${n.action} ${n.fqn}`)
            .join(", ")}. Nothing was changed.`,
        ),
      );
    }
    if (creates === 1) {
      const file = ledgerFileFor(ctx.engine, ctx.scratch.stage);
      const ledger = readLedger(file);
      if (ledger.creates.length >= MAX_CREATES) {
        return yield* Effect.fail(
          new GuardRefused(
            `[${ctx.engine}:${phase}] refused: ${file} already records ${ledger.creates.length} instance creates (cap ${MAX_CREATES}).`,
          ),
        );
      }
      recordCreate(file, phase);
    }
    yield* Effect.logInfo(
      `[${ctx.engine}:${phase}] plan: ${nodes.map((n) => `${n.fqn}=${n.action}`).join(", ")}`,
    );
    const started = Date.now();
    const deployed = yield* ctx.scratch.deploy(stack);
    yield* Effect.logInfo(
      `[${ctx.engine}:${phase}] deployed in ${Math.round((Date.now() - started) / 1000)} s`,
    );
    return { deployed, actions: Object.fromEntries(nodes.map((n) => [n.fqn, n.action])) };
  });

/** The plan's action per fqn, without applying it. */
export const planActions = <A, E, R>(ctx: DataContext, stack: Effect.Effect<A, E, R>) =>
  Effect.map(
    ctx.scratch.plan(stack),
    (plan) =>
      Object.fromEntries(planNodes(plan as Plan.Plan).map((n) => [n.fqn, n.action])) as Record<
        string,
        string
      >,
  );

/** `base`'s precondition: no instance named after the suite live in the account unless state holds it. */
export const checkNoStrayInstance = (ctx: DataContext, instanceName: string) =>
  Effect.gen(function* () {
    const row = yield* instanceInState(ctx);
    if (row !== undefined) return row;
    const stray = (yield* ctx.instances).filter(
      (i) => i.name === instanceName && i.status !== "destroyed",
    );
    if (stray.length > 0) {
      return yield* Effect.fail(
        new GuardRefused(
          `[${ctx.engine}:base] refused: state holds no instance, but the account has ${stray
            .map((i) => `${i.id} (${i.status})`)
            .join(", ")} named ${instanceName}.`,
        ),
      );
    }
    return undefined;
  });

// ---------------------------------------------------------------------------
// Watching statuses while a deploy runs
// ---------------------------------------------------------------------------

/**
 * Poll `observe` every `interval` while `effect` runs and log each change
 * with the seconds elapsed since the start. Returns the effect's result and
 * the transitions seen (`"12s provisioning"`).
 */
export const watching = <A, E, R>(
  label: string,
  observe: Effect.Effect<string | undefined, unknown>,
  effect: Effect.Effect<A, E, R>,
  interval = "5 seconds" as const,
) =>
  Effect.gen(function* () {
    const started = Date.now();
    const seen: Array<string> = [];
    let last: string | undefined = "(none)";
    const poll = Effect.gen(function* () {
      const now = yield* observe.pipe(Effect.orElseSucceed(() => "(read failed)"));
      if (now !== last) {
        last = now;
        const entry = `${Math.round((Date.now() - started) / 1000)}s ${now ?? "(absent)"}`;
        seen.push(entry);
        yield* Effect.logInfo(`[${label}] ${entry}`);
      }
    });
    const fiber = yield* Effect.forkChild(
      Effect.repeat(poll, Schedule.spaced(interval)) as Effect.Effect<unknown>,
    );
    const result = yield* effect;
    yield* poll;
    yield* Fiber.interrupt(fiber);
    return { result, transitions: seen };
  });

// ---------------------------------------------------------------------------
// Talking to the real thing
// ---------------------------------------------------------------------------

/** A RESP command line (array of bulk strings). */
const resp = (args: ReadonlyArray<string>) =>
  `*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join("")}`;

/** Parse one RESP reply from the front of `buffer`; `undefined` while incomplete. */
const parseReply = (buffer: string): { value: string; rest: string } | undefined => {
  const end = buffer.indexOf("\r\n");
  if (end < 0) return undefined;
  const head = buffer.slice(0, end);
  const kind = head[0];
  if (kind === "+" || kind === "-" || kind === ":") {
    return { value: head, rest: buffer.slice(end + 2) };
  }
  if (kind === "$") {
    const length = Number(head.slice(1));
    if (length < 0) return { value: "(nil)", rest: buffer.slice(end + 2) };
    const body = buffer.slice(end + 2);
    if (Buffer.byteLength(body) < length + 2) return undefined;
    return { value: body.slice(0, length), rest: body.slice(length + 2) };
  }
  return { value: head, rest: buffer.slice(end + 2) };
};

/**
 * Open a TLS connection to a Valkey endpoint and run `commands` in order
 * (each a RESP array), returning one reply per command. Bounded: 20 s.
 */
export const valkeyOverTls = (options: {
  readonly host: string;
  /** Connect to this address instead of resolving `host` (still verified as `host`). */
  readonly address?: string | undefined;
  readonly port: number;
  readonly ca: string | undefined;
  readonly commands: ReadonlyArray<ReadonlyArray<string>>;
}) =>
  Effect.tryPromise({
    try: () =>
      new Promise<Array<string>>((resolve, reject) => {
        const replies: Array<string> = [];
        let buffer = "";
        const socket = tls.connect({
          host: options.address ?? options.host,
          port: options.port,
          servername: options.host,
          ...(options.ca === undefined ? {} : { ca: options.ca }),
        });
        const timer = setTimeout(() => {
          socket.destroy();
          reject(new Error(`no complete answer within 20 s (got ${replies.length} replies)`));
        }, 20_000);
        socket.on("secureConnect", () => {
          socket.write(options.commands.map(resp).join(""));
        });
        socket.on("data", (chunk) => {
          buffer += chunk.toString("utf8");
          for (;;) {
            const reply = parseReply(buffer);
            if (reply === undefined) break;
            replies.push(reply.value);
            buffer = reply.rest;
          }
          if (replies.length >= options.commands.length) {
            clearTimeout(timer);
            socket.end();
            resolve(replies);
          }
        });
        socket.on("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
      }),
    catch: (error) => new Error(`valkey TLS: ${String(error)}`),
  });

/** A bare TLS handshake to `host:port` (bounded 15 s): the peer certificate's subject CN. */
export const tlsHandshake = (host: string, port: number, ca: string | undefined) =>
  Effect.tryPromise({
    try: () =>
      new Promise<{ authorized: boolean; subject: string | undefined; protocol: string | null }>(
        (resolve, reject) => {
          const socket = tls.connect({
            host,
            port,
            servername: host,
            ...(ca === undefined ? {} : { ca }),
          });
          const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error("TLS handshake timed out after 15 s"));
          }, 15_000);
          socket.on("secureConnect", () => {
            clearTimeout(timer);
            const cert = socket.getPeerCertificate();
            resolve({
              authorized: socket.authorized,
              subject: cert?.subject?.CN as string | undefined,
              protocol: socket.getProtocol(),
            });
            socket.end();
          });
          socket.on("error", (error) => {
            clearTimeout(timer);
            reject(error);
          });
        },
      ),
    catch: (error) => new Error(`TLS ${host}:${port}: ${String(error)}`),
  });

/** Retry a connectivity check for up to ~3 minutes (DNS and public endpoints settle after `running`). */
export const eventually = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.retry(effect, { schedule: Schedule.spaced("10 seconds"), times: 18 });

/**
 * One query over ClickHouse's HTTP(S) interface with basic auth (Bun's
 * `fetch` takes the CA as `tls.ca`). Bounded: 15 s. Returns the trimmed body.
 */
export const clickhouseQuery = (options: {
  readonly url: string;
  readonly user: string;
  readonly password: string;
  readonly ca: string | undefined;
  readonly sql: string;
  /** `?database=` (else the user's default database). */
  readonly database?: string | undefined;
}) =>
  Effect.tryPromise({
    try: async () => {
      const database =
        options.database === undefined ? "" : `&database=${encodeURIComponent(options.database)}`;
      const query = `query=${encodeURIComponent(options.sql)}${database}`;
      const response = await fetch(`${options.url}/?${query}`, {
        headers: {
          Authorization: `Basic ${Buffer.from(`${options.user}:${options.password}`).toString("base64")}`,
        },
        signal: AbortSignal.timeout(15_000),
        ...(options.ca === undefined ? {} : { tls: { ca: options.ca } }),
      } as RequestInit);
      const body = (await response.text()).trim();
      if (response.status !== 200) throw new Error(`${response.status}: ${body.slice(0, 300)}`);
      return body;
    },
    catch: (error) => new Error(`clickhouse HTTPS: ${String(error)}`),
  });

/**
 * After a destroy: delete the snapshots of a destroyed instance the stack
 * doesn't track (its scheduled snapshots, which carry no ownership marker
 * and outlive the instance), waiting while one is still `pending` (a pending
 * snapshot refuses the delete). Bounded: 15 minutes. Returns what it deleted.
 */
export const drainSnapshots = <S extends { readonly id?: unknown; readonly status?: string }>(
  label: string,
  list: Effect.Effect<ReadonlyArray<S>, unknown>,
  remove: (id: string) => Effect.Effect<unknown, unknown>,
) =>
  Effect.gen(function* () {
    const deleted: Array<string> = [];
    const started = Date.now();
    while (Date.now() - started < 15 * 60_000) {
      const left = (yield* list).filter((s) => s.status !== "deleting");
      if (left.length === 0) return deleted;
      for (const snapshot of left) {
        if (snapshot.status === "pending") continue;
        const id = String(snapshot.id);
        const outcome = yield* Effect.result(remove(id));
        yield* Effect.logInfo(
          `[${label}] delete leftover snapshot ${id} (${snapshot.status}): ${outcome._tag}`,
        );
        if (outcome._tag === "Success") deleted.push(id);
      }
      yield* Effect.sleep("10 seconds");
    }
    return yield* Effect.fail(new Error(`[${label}] snapshots still left after 15 minutes`));
  });
