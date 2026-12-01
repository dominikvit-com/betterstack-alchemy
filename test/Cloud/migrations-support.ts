/**
 * Test support for the `migrations` prop of `Cloud.Postgres` / `Cloud.MySQL`:
 * a recording in-memory `SqlExecutor` (the statements, their order, the
 * transactions and the `__alchemy_migrations` rows), an executor on a real
 * in-process PostgreSQL (PGlite), the {@link MigrationsTransport} layers that
 * hand them to the provider, and migration directories on disk.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MigrationError, makePgMigrationExecutor } from "@alchemy.run/sql/Migrations";
import { PGlite } from "@electric-sql/pglite";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  type MigrationExecutor,
  type MigrationTarget,
  MigrationsTransport,
} from "../../src/internal/migrations.ts";

/** What the fake database saw and holds. */
export interface FakeDatabase {
  readonly dialect: "postgres" | "mysql";
  /** Every `batch` (one transaction each) that committed, statements in order. */
  readonly committed: Array<ReadonlyArray<string>>;
  /** Batches that failed and rolled back. */
  readonly rolledBack: Array<ReadonlyArray<string>>;
  /** Tables created (by name, unquoted). */
  readonly tables: Set<string>;
  /** `__alchemy_migrations` rows: name and hash, in insert order. */
  readonly rows: Array<{ name: string; hash: string }>;
  /** Every target the transport was asked to connect to. */
  readonly targets: Array<MigrationTarget>;
  /** Fail (and roll back) the batch containing a statement that matches. */
  failOn: RegExp | undefined;
}

export const fakeDatabase = (dialect: "postgres" | "mysql"): FakeDatabase => ({
  dialect,
  committed: [],
  rolledBack: [],
  tables: new Set(),
  rows: [],
  targets: [],
  failOn: undefined,
});

const unquote = (identifier: string) => identifier.replace(/^[`"]|[`"]$/g, "");

/** Bookkeeping columns, as `information_schema.columns` would list them. */
const ALCHEMY_COLUMNS = [
  { name: "id", type: "integer" },
  { name: "hash", type: "text" },
  { name: "created_at", type: "bigint" },
  { name: "name", type: "text" },
  { name: "applied_at", type: "timestamp" },
];

/** A `SqlExecutor` over {@link FakeDatabase}: transactional batches, introspection, bookkeeping. */
export const fakeExecutor = (db: FakeDatabase): MigrationExecutor => ({
  dialect: db.dialect,
  query: (sql) =>
    Effect.sync(() => {
      const columns = sql.match(/information_schema\.columns[\s\S]*table_name = '([^']+)'/i);
      if (columns) return db.tables.has(columns[1]!) ? ALCHEMY_COLUMNS.map((c) => ({ ...c })) : [];
      const bookkeeping = sql.match(/^SELECT name, hash FROM ([`"][^`"]+[`"])/);
      if (bookkeeping) {
        return db.tables.has(unquote(bookkeeping[1]!)) ? db.rows.map((row) => ({ ...row })) : [];
      }
      return [];
    }),
  batch: (statements) =>
    Effect.suspend(() => {
      if (db.failOn !== undefined && statements.some((statement) => db.failOn!.test(statement))) {
        db.rolledBack.push([...statements]);
        return Effect.fail(new MigrationError({ message: "fake: statement failed" }));
      }
      for (const statement of statements) {
        const created = statement.match(/^CREATE TABLE (?:IF NOT EXISTS )?([`"][^`"]+[`"]|\w+)/i);
        if (created) db.tables.add(unquote(created[1]!));
        const inserted = statement.match(
          /^INSERT INTO [`"]__alchemy_migrations[`"] \(hash, created_at, name\) VALUES \('([^']*)', [^,]+, '([^']*)'\)/,
        );
        if (inserted) db.rows.push({ hash: inserted[1]!, name: inserted[2]! });
      }
      db.committed.push([...statements]);
      return Effect.void;
    }),
});

/** A {@link MigrationsTransport} layer that runs every migration on `db`. */
export const fakeTransport = (db: FakeDatabase) =>
  Layer.succeed(MigrationsTransport, {
    withExecutor: (target, apply) =>
      Effect.suspend(() => {
        db.targets.push(target);
        return apply(fakeExecutor(db));
      }),
  });

/**
 * A `SqlExecutor` on a real PostgreSQL engine in process (PGlite), built by
 * `@alchemy.run/sql`'s own `makePgMigrationExecutor` over a `pg`-shaped
 * client: transactions, DDL and bookkeeping run for real.
 */
export const pgliteExecutor = (pg: PGlite): MigrationExecutor =>
  makePgMigrationExecutor({
    query: (sql: string, params?: unknown[]) =>
      params !== undefined && params.length > 0
        ? pg.query(sql, params)
        : pg.exec(sql).then((results) => ({ rows: results.at(-1)?.rows ?? [] })),
  } as never) as MigrationExecutor;

/** A {@link MigrationsTransport} layer that runs every migration on `pg`. */
export const pgliteTransport = (pg: PGlite, targets: Array<MigrationTarget> = []) =>
  Layer.succeed(MigrationsTransport, {
    withExecutor: (target, apply) =>
      Effect.suspend(() => {
        targets.push(target);
        return apply(pgliteExecutor(pg));
      }),
  });

export { PGlite };

/** A fresh migrations directory holding `files` (name → SQL). */
export const migrationsDir = (label: string, files: Record<string, string>): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `betterstack-migrations-${label}-`));
  writeMigrations(dir, files);
  return dir;
};

/** Write (or overwrite) migration files in `dir`. */
export const writeMigrations = (dir: string, files: Record<string, string>): void => {
  for (const [name, sql] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), sql);
};
