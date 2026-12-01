/**
 * `withMigrations(resource, layer, spec)` — the `migrations` prop of the SQL
 * engines (`Cloud.Postgres`, `Cloud.MySQL`), on Alchemy's shared engine in
 * `@alchemy.run/sql/Migrations` (the provider supplies only a `SqlExecutor`,
 * as Alchemy's doctrine for SQL databases says: "SQL database migrations"
 * in Alchemy's AGENTS.md).
 *
 * - `diff`: unchanged props, but pending files in the directory (or a moved
 *   bookkeeping table) → `update`; an edited or deleted applied file is an
 *   `update` too, whose apply then fails with `RewrittenMigrationHistoryError`
 *   (history is forward-only: never re-run, never replace the database).
 * - `reconcile`: last, after the instance is `running` and its credentials
 *   are attributes; `runMigrations` hashes the directory, opens one
 *   connection (the {@link MigrationsTransport}), applies the pending files
 *   in order — each file's statements and its `__alchemy_migrations` row in
 *   one transaction — and the hashes land in `migrationsHashes`.
 * - `read`/`lookup`: carry the migration attributes over from the state, so
 *   a drift check of an unchanged database is clean.
 *
 * `@alchemy.run/sql` (and `pg` / `mysql2`) are optional peer dependencies:
 * they are imported only when a resource has `migrations`, so the package
 * loads without them.
 *
 * Transport: the deploying machine connects over the instance's PUBLIC
 * connection URI, TLS verified against its `caCertificate`. Nothing is opened
 * implicitly: without `publicAccess` (or when the connection is refused, e.g.
 * by a firewall) the deploy fails with the typed {@link MigrationsUnreachable}
 * that says what to set. Tests swap the transport with a
 * {@link MigrationsTransport} layer.
 */
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import type { ResourceClassLike, ResourceLike } from "alchemy/Resource";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type { CrudRequirements } from "./crud.ts";

// ---------------------------------------------------------------------------
// The public surface (no type from `@alchemy.run/sql` leaks into it)
// ---------------------------------------------------------------------------

/**
 * Where the migrations are, the shapes `@alchemy.run/sql/Migrations` accepts:
 * a directory path; `{ dir, table? }` to name the bookkeeping table; or a
 * `Drizzle.Schema` resource (anything with `out`, its migrations directory).
 * Flat `.sql` files, drizzle-kit and Prisma directory layouts are read; a
 * database migrated before by drizzle-kit or Prisma is adopted once.
 */
export type MigrationsInput =
  | string
  | {
      /** Directory containing the migration files. */
      dir: string;
      /** The bookkeeping table. Defaults to `__alchemy_migrations`. */
      table?: string;
    }
  | {
      /** A `Drizzle.Schema`-shaped resource output: its migrations directory. */
      out: string;
    };

/** The `migrations` prop of a SQL database resource. */
export interface MigrationsProps {
  /**
   * SQL migrations to apply on deploy, after the instance is `running`: a
   * directory (flat `.sql` files sorted by name, or a drizzle-kit / Prisma
   * layout), `{ dir, table }`, or a `Drizzle.Schema`. Applied over the
   * instance's PUBLIC endpoint from the deploying machine (needs
   * `publicAccess: true` and a firewall rule for that machine). History is
   * forward-only: a new file must sort after every applied one
   * (`NonLinearMigrationHistoryError` otherwise), and an applied file that
   * was edited or removed fails the deploy with
   * `RewrittenMigrationHistoryError`; add a new migration instead. Renaming
   * an applied file without changing it keeps it applied. Bookkeeping is the
   * `__alchemy_migrations` table. Needs the optional peer dependencies
   * `@alchemy.run/sql` and the driver (`pg` or `mysql2`).
   */
  migrations?: MigrationsInput;
}

/** The attributes every SQL database resource with `migrations` exposes. */
export interface MigrationsAttributes {
  /** Directory of the applied SQL migrations (`undefined` without `migrations`). */
  migrationsDir: string | undefined;
  /** The bookkeeping table the migrations were recorded in. */
  migrationsTable: string | undefined;
  /** Content hash (sha256) of every applied migration file, by name. */
  migrationsHashes: Record<string, string>;
}

/**
 * The migrations could not reach the database from the deploying machine.
 * `reason`: `no-public-endpoint` — the instance has no public endpoint
 * (`publicAccess` is off); `connection-failed` — the endpoint refused or
 * dropped the connection (a firewall, TLS, a wrong password). The message
 * says what to set; it never carries a secret.
 */
export class MigrationsUnreachable extends Data.TaggedError("MigrationsUnreachable")<{
  readonly message: string;
  readonly resourceType: string;
  readonly reason: "no-public-endpoint" | "connection-failed";
  /** `host:port` the deploy tried, when it had one. */
  readonly endpoint?: string | undefined;
}> {}

/**
 * `migrations` needs an optional peer dependency that isn't installed (or
 * can't be loaded): `@alchemy.run/sql`, or the driver (`pg` for Postgres,
 * `mysql2` for MySQL). The message names the package and the install line.
 */
export class MissingPeerDependency extends Data.TaggedError("MissingPeerDependency")<{
  readonly message: string;
  /** The package to install. */
  readonly package: string;
  /** The install command, such as `npm install pg`. */
  readonly install: string;
  readonly cause?: unknown;
}> {}

/** How the optional peers are loaded (`import()`; tests swap it). */
export type ImportModule = (specifier: string) => Promise<unknown>;

/** The optional peers, overridable (tests simulate one that isn't installed). */
export const MigrationsPeers = Context.Reference<{ readonly importModule: ImportModule }>(
  "betterstack-alchemy/MigrationsPeers",
  { defaultValue: () => ({ importModule: (specifier) => import(specifier) }) },
);

const VERSIONED: Record<string, string> = { "@alchemy.run/sql": "@alchemy.run/sql@2.0.0-beta.87" };

/** Load `specifier` (from the optional peer `pkg`), failing with {@link MissingPeerDependency}. */
const loadPeer = <M>(
  importModule: ImportModule,
  specifier: string,
  pkg: string,
  resourceType: string,
): Effect.Effect<M, MissingPeerDependency> => {
  const install = `npm install ${VERSIONED[pkg] ?? pkg}`;
  return Effect.tryPromise({
    try: () => importModule(specifier) as Promise<M>,
    catch: (cause) =>
      new MissingPeerDependency({
        package: pkg,
        install,
        cause,
        message:
          `${resourceType}: \`migrations\` needs the optional peer dependency \`${pkg}\`, which ` +
          `could not be loaded. Install it in your project: \`${install}\` (or \`bun add ` +
          `${VERSIONED[pkg] ?? pkg}\`).`,
      }),
  });
};

type SqlMigrations = typeof import("@alchemy.run/sql/Migrations");
type SqlPostgresDriver = typeof import("@alchemy.run/sql/PostgresDriver");

// ---------------------------------------------------------------------------
// The transport
// ---------------------------------------------------------------------------

/** What a migrations run needs to know about the database it targets. */
export interface MigrationTarget {
  readonly dialect: "postgres" | "mysql";
  readonly resourceType: string;
  /** The direct public URI with the password (`publicConnectionUri`). */
  readonly publicConnectionUri: Redacted.Redacted<string> | undefined;
  /** The CA (PEM) that signs the server certificate (`caCertificate`). */
  readonly caCertificate: string | undefined;
  /**
   * The instance's public IP addresses (`endpoint.publicIps`), dialled while
   * the public hostname doesn't resolve on the deploying machine (TLS is
   * still verified against the hostname).
   */
  readonly publicIps?: ReadonlyArray<string> | undefined;
}

/**
 * `@alchemy.run/sql`'s `SqlExecutor`, structurally (so its types stay out of
 * this package's declarations): what the shared engine runs migrations on.
 */
export interface MigrationExecutor {
  readonly dialect: "postgres" | "mysql";
  readonly query: (
    sql: string,
    params?: ReadonlyArray<unknown>,
  ) => Effect.Effect<Array<Record<string, unknown>>, any>;
  readonly batch: (statements: ReadonlyArray<string>) => Effect.Effect<void, any>;
}

/** Opens a connection to `target`, hands its executor to `apply`, always closes it. */
export interface MigrationsTransportShape {
  readonly withExecutor: (
    target: MigrationTarget,
    apply: (executor: MigrationExecutor) => Effect.Effect<void, any, any>,
  ) => Effect.Effect<void, any, any>;
}

const PORTS = { postgres: 5432, mysql: 3306 } as const;

/** `text` with every occurrence of the URI's password replaced (error messages). */
const scrub = (text: string, uri: string): string => {
  const password = URL.canParse(uri) ? decodeURIComponent(new URL(uri).password) : "";
  return [password, encodeURIComponent(password), uri]
    .filter((secret) => secret.length >= 4)
    .reduce((out, secret) => out.split(secret).join("<redacted>"), text);
};

/** A connect failure worth retrying: the public hostname or port isn't there yet. */
const retriable = (cause: unknown): boolean => {
  const code = (cause as { code?: unknown } | undefined)?.code;
  return code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "ECONNREFUSED";
};

/**
 * A connect that timed out (`ETIMEDOUT`): packets dropped. Right after an
 * instance reports `running` its public endpoint can drop them for a while
 * (observed live on a new `MY1`, 2026-12-01: `connect ETIMEDOUT` about 10 s
 * after `running`, the port open 40 s later). A firewall that doesn't admit
 * this machine drops them too, and for good, so this is retried only for
 * {@link TIMEOUT_RETRY_MS} after the first connect, not the full budget.
 */
const timedOut = (cause: unknown): boolean =>
  (cause as { code?: unknown } | undefined)?.code === "ETIMEDOUT";

/** How long after the first connect a timed-out connect is still retried. */
const TIMEOUT_RETRY_MS = 120_000;

/** Resolves a hostname on the deploying machine (rejects with the resolver's `code`). */
export type LookupHost = (hostname: string) => Promise<unknown>;

const lookupHost: LookupHost = (hostname) =>
  import("node:dns").then((dns) => dns.promises.lookup(hostname));

/**
 * The IP to dial instead of `hostname`, or `undefined` to dial the hostname:
 * one of `publicIps` (IPv4 first) while the hostname doesn't resolve here.
 */
const fallbackAddress = (
  hostname: string,
  publicIps: ReadonlyArray<string> | undefined,
  lookup: LookupHost,
): Effect.Effect<string | undefined> =>
  publicIps === undefined || publicIps.length === 0
    ? Effect.succeed(undefined)
    : Effect.promise(() =>
        lookup(hostname).then(
          () => undefined,
          (error: { code?: unknown } | undefined) =>
            error?.code === "ENOTFOUND" || error?.code === "EAI_AGAIN"
              ? (publicIps.find((ip) => !ip.includes(":")) ?? publicIps[0])
              : undefined,
        ),
      );

/**
 * The default transport: a `pg` / `mysql2` connection from the deploying
 * machine to the instance's public URI, TLS verified against its
 * `caCertificate` (`rejectUnauthorized`). A connect is retried for up to
 * three minutes (36 × 5 s) on a hostname or port that isn't up yet: the
 * public hostname of a just-created instance can still be unresolvable
 * (`ENOTFOUND`) more than 30 s after the API reports it `running` (observed
 * live on a new `MY1`, 2026-12-01), and so can one whose `publicAccess` was
 * just turned on. A resolver that saw the name before it existed keeps the
 * negative answer for the zone's negative TTL (30 minutes for
 * `betterstackdb.com`), so retrying alone doesn't help there: while the
 * hostname doesn't resolve, the connection dials one of the instance's
 * `publicIps` instead, with TLS still verified against the hostname (SNI
 * and certificate identity).
 */
export const publicEndpointTransport = (
  options: {
    readonly retries?: number;
    readonly interval?: Duration.Input;
    readonly importModule?: ImportModule;
    /** How the public hostname is resolved before connecting (tests swap it). */
    readonly lookup?: LookupHost;
  } = {},
): MigrationsTransportShape => ({
  withExecutor: (target, apply) =>
    Effect.gen(function* () {
      const uri = target.publicConnectionUri;
      const port = PORTS[target.dialect];
      if (uri === undefined) {
        return yield* new MigrationsUnreachable({
          resourceType: target.resourceType,
          reason: "no-public-endpoint",
          message:
            `${target.resourceType}: migrations run from the deploying machine over the instance's ` +
            `public endpoint, and it has none. Set \`publicAccess: true\` and attach a ` +
            `\`Cloud.Firewall\` (\`firewallIds\`) with an inbound rule admitting this machine's ` +
            `address on TCP ${port} — or leave out \`migrations\` and run them from a ` +
            `\`Cloud.Service\` inside the instance's network.`,
        });
      }
      const raw = Redacted.value(uri);
      const url = new URL(raw);
      const endpoint = `${url.hostname}:${url.port || port}`;
      const ssl = {
        rejectUnauthorized: true,
        ...(target.caCertificate ? { ca: target.caCertificate } : {}),
      };
      const importModule = options.importModule ?? ((specifier) => import(specifier));
      const sql = yield* loadPeer<SqlMigrations>(
        importModule,
        "@alchemy.run/sql/Migrations",
        "@alchemy.run/sql",
        target.resourceType,
      );
      // The driver: loaded here so a missing one is named, not read as a refused connection.
      yield* loadPeer(
        importModule,
        target.dialect === "postgres" ? "pg" : "mysql2/promise",
        target.dialect === "postgres" ? "pg" : "mysql2",
        target.resourceType,
      );
      // The hostname may not resolve here yet: dial a public IP, verify TLS against the name.
      const address = yield* fallbackAddress(
        url.hostname,
        target.publicIps,
        options.lookup ?? lookupHost,
      );
      const net =
        address === undefined || target.dialect !== "mysql"
          ? undefined
          : yield* Effect.promise(() => import("node:net"));
      let connectFailed = false;
      const firstConnect = Date.now();
      const connect = {
        retryConnect: {
          while: (cause: unknown) =>
            retriable(cause) || (timedOut(cause) && Date.now() - firstConnect < TIMEOUT_RETRY_MS),
          times: options.retries ?? 36,
          interval: options.interval ?? "5 seconds",
        },
        onConnectFailure: (error: any) => {
          connectFailed = true;
          return error;
        },
      };
      const run: Effect.Effect<void, any, any> =
        target.dialect === "postgres"
          ? Effect.gen(function* () {
              const { stripSslQueryParams } = yield* loadPeer<SqlPostgresDriver>(
                importModule,
                "@alchemy.run/sql/PostgresDriver",
                "@alchemy.run/sql",
                target.resourceType,
              );
              const dial = new URL(stripSslQueryParams(raw));
              if (address !== undefined) {
                dial.hostname = address.includes(":") ? `[${address}]` : address;
              }
              return yield* sql.withPgExecutor(
                {
                  connectionString: dial.toString(),
                  // `pg` sends no SNI for an IP and checks the identity against `servername`.
                  ssl: address === undefined ? ssl : { ...ssl, servername: url.hostname },
                  connectionTimeoutMillis: 15_000,
                },
                (executor) => apply(executor as MigrationExecutor),
                connect,
              );
            })
          : sql.withMySqlExecutor(
              {
                host: url.hostname,
                port: Number(url.port || port),
                user: decodeURIComponent(url.username),
                password: decodeURIComponent(url.password),
                database: decodeURIComponent(url.pathname.replace(/^\//, "")) || undefined,
                ssl,
                connectTimeout: 15_000,
                // A flat `.sql` file is one statement list (only `--> statement-breakpoint`
                // splits it); `mysql2` refuses several statements in one query without this
                // (observed live, 2026-12-01: ER_PARSE_ERROR at the second statement).
                multipleStatements: true,
                // `host` stays the name (SNI and identity check); the socket dials the IP.
                ...(address === undefined || net === undefined
                  ? {}
                  : { stream: () => net.connect(Number(url.port || port), address) }),
              },
              (executor) => apply(executor as MigrationExecutor),
              connect,
            );
      return yield* run.pipe(
        Effect.mapError((error: any) =>
          connectFailed
            ? new MigrationsUnreachable({
                resourceType: target.resourceType,
                reason: "connection-failed",
                endpoint,
                message:
                  `${target.resourceType}: migrations could not connect to ${endpoint} ` +
                  `(${scrub(String(error?.message ?? error), raw)}). The deploying machine ` +
                  `needs \`publicAccess: true\` on the instance and a \`Cloud.Firewall\` rule ` +
                  `admitting its address on TCP ${port}; TLS is verified against the ` +
                  `instance's \`caCertificate\`.`,
              })
            : error?._tag === "MigrationError"
              ? Object.assign(error, { message: scrub(String(error.message), raw) })
              : error,
        ),
      );
    }),
});

/**
 * The transport migrations use. Defaults to {@link publicEndpointTransport};
 * a layer overrides it (tests run the migrations on an in-process engine or
 * a recording fake). Read once, when the provider layer is built.
 */
export const MigrationsTransport = Context.Reference<MigrationsTransportShape>(
  "betterstack-alchemy/MigrationsTransport",
  { defaultValue: () => publicEndpointTransport() },
);

// ---------------------------------------------------------------------------
// The provider wrapper
// ---------------------------------------------------------------------------

const DEFAULT_TABLE = "__alchemy_migrations";

const inputOf = (
  props: MigrationsProps | undefined,
): { dir: string; table?: string } | undefined => {
  const migrations = props?.migrations;
  if (migrations === undefined) return undefined;
  if (typeof migrations === "string") return { dir: migrations };
  if ("out" in migrations) return { dir: migrations.out };
  return migrations;
};

/** The migration attributes kept from the previous state (no migrations run). */
const carried = (
  input: { dir: string; table?: string } | undefined,
  previous: Partial<MigrationsAttributes> | undefined,
): MigrationsAttributes => ({
  migrationsDir: input?.dir ?? previous?.migrationsDir,
  migrationsTable: previous?.migrationsTable,
  migrationsHashes: previous?.migrationsHashes ?? {},
});

/** The instance's public IPs from its `endpoint` (Postgres and MySQL answer `publicIps`). */
const publicIpsOf = (attrs: {
  readonly endpoint?: { readonly publicIps?: ReadonlyArray<{ readonly ip?: string }> };
}): ReadonlyArray<string> | undefined => {
  const ips = (attrs.endpoint?.publicIps ?? []).flatMap((entry) =>
    typeof entry.ip === "string" ? [entry.ip] : [],
  );
  return ips.length === 0 ? undefined : ips;
};

export interface MigrationsSpec {
  readonly dialect: "postgres" | "mysql";
}

/** Wrap a SQL engine's provider layer with the `migrations` prop (see the module doc). */
export const withMigrations = <R extends ResourceLike>(
  resource: ResourceClassLike<R>,
  layer: Layer.Layer<Provider.Provider<R>, never, CrudRequirements>,
  spec: MigrationsSpec,
): Layer.Layer<Provider.Provider<R>, never, CrudRequirements> => {
  const tag = Provider.Provider<R>(resource.Type);
  return Layer.effect(
    tag as any,
    Effect.gen(function* () {
      const service = yield* tag;
      const transport = yield* MigrationsTransport;
      const lookup = service.lookup;
      const { importModule } = yield* MigrationsPeers;
      const registry = loadPeer<SqlMigrations>(
        importModule,
        "@alchemy.run/sql/Migrations",
        "@alchemy.run/sql",
        resource.Type,
      );
      return {
        ...service,
        diff: (input: any) =>
          Effect.gen(function* () {
            const diff = yield* service.diff!(input);
            if (diff !== undefined && diff.action !== "noop") return diff;
            if (!isResolved(input.news) || inputOf(input.news) === undefined) return diff;
            const { diffMigrations } = yield* registry;
            const output = input.output ?? undefined;
            const changed = yield* diffMigrations({
              news: input.news,
              output:
                output === undefined
                  ? undefined
                  : {
                      migrationsTable: output.migrationsTable,
                      migrationsHashes: output.migrationsHashes ?? {},
                    },
            });
            // Pending (or rewritten) files update in place; never a replace.
            return changed ? ({ action: "update" } as const) : diff;
          }),
        reconcile: (input: any) =>
          Effect.gen(function* () {
            const attrs: any = yield* service.reconcile(input);
            const migrations = inputOf(input.news);
            const previous = input.output as Partial<MigrationsAttributes> | undefined;
            if (migrations === undefined) return { ...attrs, ...carried(undefined, previous) };
            const { classifyMigrationHistory, runMigrations } = yield* registry;
            // Nothing pending against the hashes this same database recorded: no
            // connection at all (so `publicAccess` can be turned off once migrated, and a
            // firewall that no longer admits the deployer doesn't fail unrelated changes).
            if (
              previous !== undefined &&
              (previous as { id?: unknown }).id === attrs.id &&
              previous.migrationsTable !== undefined
            ) {
              const change = yield* classifyMigrationHistory({
                news: input.news,
                output: {
                  migrationsTable: previous.migrationsTable,
                  migrationsHashes: previous.migrationsHashes ?? {},
                },
              });
              if (change.kind === "none") {
                return {
                  ...attrs,
                  migrationsDir: migrations.dir,
                  migrationsTable: previous.migrationsTable,
                  migrationsHashes: previous.migrationsHashes ?? {},
                } satisfies MigrationsAttributes & Record<string, unknown>;
              }
            }
            const run = yield* Effect.withSpan(
              runMigrations({
                input: migrations,
                stamped: { table: previous?.migrationsTable },
                withExecutor: (apply: (executor: any) => Effect.Effect<void, any, any>) =>
                  transport.withExecutor(
                    {
                      dialect: spec.dialect,
                      resourceType: resource.Type,
                      publicConnectionUri: attrs.publicConnectionUri,
                      caCertificate: attrs.caCertificate,
                      publicIps: publicIpsOf(attrs),
                    },
                    apply,
                  ),
              }),
              "betterstack.migrations.apply",
              { attributes: { "migrations.dir": migrations.dir, "db.system": spec.dialect } },
            );
            return {
              ...attrs,
              migrationsDir: migrations.dir,
              migrationsTable: run.resolved.table ?? migrations.table ?? DEFAULT_TABLE,
              migrationsHashes: run.hashes,
            } satisfies MigrationsAttributes & Record<string, unknown>;
          }),
        read: (input: any) =>
          Effect.gen(function* () {
            const found = yield* service.read!(input);
            if (found === undefined) return found;
            const attrs = { ...found, ...carried(inputOf(input.olds), input.output) };
            return Unowned.is(found) ? Unowned(attrs) : attrs;
          }),
        lookup:
          lookup === undefined
            ? undefined
            : (input: any) =>
                Effect.map(lookup(input), (found: any) =>
                  found === undefined ? undefined : { ...found, ...carried(undefined, undefined) },
                ),
      };
    }),
  ).pipe(Layer.provide(layer)) as any;
};
