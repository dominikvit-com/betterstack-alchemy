import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { same } from "../internal/fields.ts";
import { orUndefined } from "../internal/gone.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Telemetry from "../sdk/services/telemetry.ts";

/** Props of {@link Connection}. Every change replaces the connection (the API has no update). */
export interface ConnectionProps
  extends Omit<Telemetry.CreateConnectionRequest, "teamId">, TeamProp {}

/** Attributes of {@link Connection}: the connection as the API returns it, with the credentials from create. */
export interface ConnectionAttributes extends Telemetry.Connection {
  /** The team the connection was created in, when the props named one. */
  teamId?: string | undefined;
}

/** Props for {@link Connection.lookup}: find a connection this stack doesn't manage (no password). */
export interface ConnectionLookup {
  /** The connection's id. */
  id: string;
  /** Team to look in, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type Connection = Resource<
  "BetterStack.Telemetry.Connection",
  ConnectionProps,
  ConnectionAttributes,
  never,
  Providers,
  ConnectionLookup
>;

/**
 * A connection for querying ingested data directly: ClickHouse over HTTP
 * (`clientType: "clickhouse"`, reaching every cluster its teams store data
 * on unless `cluster` names one), or a Grafana data source
 * (`clientType: "grafana"`, which needs `cluster`, a {@link Source}'s
 * `cluster`). `teamIds` are the teams whose data it reaches.
 *
 * The API has no update: every change replaces the connection, which issues
 * new credentials. The `password` (and the `sampleQuery` that contains it)
 * is returned only when the connection is created, so the attributes keep
 * the values from create; a looked-up connection has none.
 *
 * Without `validUntil` the credential expires one hour after it's created
 * and the connection disappears. An unchanged deploy does not notice (it
 * does not read the API); `alchemy drift --repair` creates a new one. Pass
 * `validUntil: null` for one that never expires (adding it later replaces
 * the connection), or a timestamp.
 * Creating connections needs a global API token (not a team-scoped
 * Telemetry token).
 *
 * @see https://betterstack.com/docs/logs/api/connections/create/
 * @see https://betterstack.com/docs/logs/query-api/connect-remotely/
 *
 * ### Querying with ClickHouse
 * **Example:** A connection that never expires, from one office
 * ```typescript
 * const sql = yield* BetterStack.Telemetry.Connection("analytics", {
 *   clientType: "clickhouse",
 *   teamIds: ["t123"],
 *   ipAllowlist: ["203.0.113.0/24"],
 *   validUntil: null,
 *   note: "Analytics notebooks",
 * });
 * const clickhouse = {
 *   CLICKHOUSE_HOST: sql.host,
 *   CLICKHOUSE_USER: sql.username,
 *   CLICKHOUSE_PASSWORD: sql.password,
 * };
 * ```
 *
 * ### Connecting Grafana
 * **Example:** A Grafana data source for one source's cluster
 * ```typescript
 * const app = yield* BetterStack.Telemetry.Source("app", { platform: "http" });
 * yield* BetterStack.Telemetry.Connection("grafana", {
 *   clientType: "grafana",
 *   cluster: app.cluster,
 *   teamIds: ["t123"],
 *   validUntil: null,
 * });
 * ```
 *
 * @resource
 * @product Telemetry
 */
export const Connection = Resource<Connection>("BetterStack.Telemetry.Connection");

/** The members whose change replaces a connection: all of them. */
const MEMBERS = [
  "clientType",
  "cluster",
  "teamIds",
  "ipAllowlist",
  "validUntil",
  "note",
  "teamId",
] as const;

/** The live connection, keeping what only create returns (`password`, `sampleQuery`). */
const toAttrs = (
  connection: Telemetry.Connection,
  kept: ConnectionAttributes | undefined,
  teamId: string | undefined,
): ConnectionAttributes => ({
  ...connection,
  ...(connection.password === undefined && kept?.password !== undefined
    ? { password: kept.password }
    : {}),
  ...(kept?.sampleQuery !== undefined ? { sampleQuery: kept.sampleQuery } : {}),
  ...(teamId !== undefined ? { teamId } : {}),
});

const get = (id: string, teamId: string | undefined) =>
  orUndefined(Telemetry.getConnection({ id, ...(teamId !== undefined ? { teamId } : {}) }));

export const ConnectionProvider = () =>
  Provider.effect(
    Connection,
    Effect.succeed({
      stables: ["id", "createdAt"],

      diff: Effect.fn(function* ({ news, olds }) {
        // Every member replaces, so one still unknown at plan time (a source created or
        // replaced in this deploy) is a replace: an update would keep the old connection.
        if (!isResolved(news)) return { action: "replace" } as const;
        const changed = MEMBERS.some((key) =>
          key === "validUntil"
            ? // `null` (never expires) is not the same as leaving it out (expires after an hour).
              (news.validUntil === null) !== (olds?.validUntil === null) ||
              !same(news.validUntil, olds?.validUntil)
            : !same(news[key], olds?.[key]),
        );
        // No update endpoint: any change is a new connection.
        return changed ? ({ action: "replace" } as const) : ({ action: "noop" } as const);
      }),

      read: Effect.fn(function* ({ output }) {
        if (output === undefined) return undefined;
        const found = yield* get(output.id, output.teamId);
        return found === undefined ? undefined : toAttrs(found, output, output.teamId);
      }),

      reconcile: Effect.fn(function* ({ news, output }) {
        if (output !== undefined) {
          const found = yield* get(output.id, output.teamId);
          // Nothing to sync: every prop change is a replace.
          if (found !== undefined) return toAttrs(found, output, output.teamId);
        }
        const created = yield* Telemetry.createConnection(news);
        return toAttrs(created, undefined, news.teamId);
      }),

      delete: Effect.fn(function* ({ output }) {
        yield* Effect.asVoid(
          orUndefined(
            Telemetry.deleteConnection({
              id: output.id,
              ...(output.teamId !== undefined ? { teamId: output.teamId } : {}),
            }),
          ),
        );
      }),

      list: () =>
        Stream.runCollect(Telemetry.listConnection.items({})).pipe(
          Effect.map((items) => Array.from(items, (c) => toAttrs(c, undefined, undefined))),
        ),

      lookup: Effect.fn(function* (lookup: ConnectionLookup) {
        const found = yield* get(lookup.id, lookup.teamId);
        return found === undefined ? undefined : toAttrs(found, undefined, lookup.teamId);
      }),
    }),
  );
