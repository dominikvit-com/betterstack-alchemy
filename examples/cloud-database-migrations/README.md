# cloud-database-migrations

A managed Postgres whose schema lives in `./migrations`, and a `Cloud.Service`
that queries it.

| File | What it is |
| --- | --- |
| `migrations/` | `0001_notes.sql` (the `notes` table), `0002_seed.sql` (a first row) |
| `src/shared.ts` | `Net` (private network), `Db` (`Cloud.Postgres` with `migrations`, `publicAccess` and the `DbAccess` firewall admitting `DEPLOYER_CIDR` on 5432), `Box` (the server) on `Net` |
| `src/api.ts` | `Api`, an HTTP Service that lists the notes over `DATABASE_URL` (the private `connectionUri`) |
| `alchemy.run.ts` | the stack |

## Deploy

```sh
bun add -d @alchemy.run/sql@2.0.0-beta.87 pg   # optional peers, needed for `migrations`
DEPLOYER_CIDR=$(curl -s https://ifconfig.me)/32 \
BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
  bunx alchemy deploy examples/cloud-database-migrations/alchemy.run.ts
```

The database and the server bill (a `PG1` and an `AM1`, monthly term).

## How the migrations reach the database

The deploying machine connects to the database's public endpoint
(`publicConnectionUri`, TLS verified against `caCertificate`), so the
instance has `publicAccess: true` and a firewall rule that admits only
`DEPLOYER_CIDR` on 5432. Nothing else can reach it from the internet. The
Service reaches the database over the private network with `connectionUri`.

Each file in `migrations/` runs once, in name order, inside a transaction
together with its row in `__alchemy_migrations`. Add `0003_….sql` and deploy:
only the new file runs (an in-place update). Editing a file that already ran
fails the deploy with `RewrittenMigrationHistoryError`; add a new file instead.

To keep the database private, leave out `publicAccess` and `migrations` and
run the migrations from a Service on `Net` instead (for example at startup,
with `@alchemy.run/sql/Migrations`' `runMigrations` and `withPgExecutor` over
`DATABASE_URL`).
