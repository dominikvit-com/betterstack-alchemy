/**
 * Read-only sweep of the live Incidents, Telemetry, Errors and Account APIs:
 * every GET operation of the generated modules, decoded with strict response
 * validation, so any disagreement between the specs and the wire fails here.
 *
 * Runs only with `BETTERSTACK_TEST_MODE=live` and the API named in
 * `BETTERSTACK_TEST_LIVE_APIS` (`incidents,telemetry,errors,account`), with a
 * global token in `BETTERSTACK_API_TOKEN` and `BETTERSTACK_TEAM_ID` (a throwaway test team).
 *
 * Rules (AGENTS.md "Live tests outside Cloud"): GET requests only -- the
 * sweep selects operations by their HTTP method and never calls anything
 * else; the credentials' team is the only team sent; `get_team` reads only
 * that team. Path parameters are filled from the first item of the parent
 * list (found by URI), so a `get_*` runs only when its list is not empty.
 *
 * Skipped as query-backed analytics rather than plain reads: traces, the
 * service map, services and their operations, log patterns and field values.
 */
import { expect, it } from "@alchemy.run/test";
import { ResponseValidation } from "@distilled.cloud/core";
import { getAnn, getProps } from "@distilled.cloud/core/annotations";
import { httpSymbol, labelSymbol } from "@distilled.cloud/core/trait";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as AST from "effect/SchemaAST";
import { fromApiToken } from "../../src/sdk/credentials.ts";
import * as Retry from "../../src/sdk/retry.ts";
import * as Account from "../../src/sdk/services/account.ts";
import * as Errors from "../../src/sdk/services/errors.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";

// The team to read: the maintainer's throwaway test team, never a real one.
const TEAM = process.env.BETTERSTACK_TEAM_ID ?? "";
const token = process.env.BETTERSTACK_API_TOKEN;
const apis = new Set(
  (process.env.BETTERSTACK_TEST_LIVE_APIS ?? "").split(",").map((s) => s.trim()),
);
const enabled = (api: string) =>
  process.env.BETTERSTACK_TEST_MODE === "live" &&
  apis.has(api) &&
  token !== undefined &&
  token !== "" &&
  TEAM !== "";

/** Query-backed reads: they run analytics queries, not plain lookups. */
const SKIP = new Set([
  "listTrace",
  "getTrace",
  "getServiceMap",
  "listService",
  "getService",
  "listServiceOperation",
  "listLogPattern",
  "getLogPattern",
  "listSourceFieldValue",
]);

/**
 * Reads that fail by design on this account, with the exact typed error:
 * holiday mode needs `user_id` with an organization token (a member of
 * another API), and the AWS / GCP sub-resources 404 on a source of another
 * platform.
 */
const EXPECTED: Record<string, string> = {
  getHolidayMode: "UnprocessableEntity",
  listAwsLogGroupSubscription: "NotFound",
  listGcpMetric: "NotFound",
};

/** Query members a read needs from a parent list: `list_metric` needs a source. */
const SCOPED: Record<string, { readonly member: string; readonly collection: string }> = {
  listMetric: { member: "sourceId", collection: "/api/v4/sources" },
  getMetric: { member: "sourceId", collection: "/api/v4/sources" },
};

interface ReadOp {
  readonly name: string;
  readonly op: (input: any) => Effect.Effect<any, any, any>;
  readonly uri: string;
  /** Path parameters: TS member name and the `{wire}` name in the URI. */
  readonly labels: ReadonlyArray<{ readonly member: string; readonly wire: string }>;
}

/** The GET operations of a generated module, from their input schemas. */
const readsOf = (module: Record<string, unknown>): ReadOp[] =>
  Object.entries(module).flatMap(([name, op]) => {
    const state = (op as Record<symbol, any> | null)?.[
      Symbol.for("@distilled.cloud/core/api/OperationState")
    ];
    const config = typeof op === "function" ? state?.configFn?.() : undefined;
    if (config === undefined) return [];
    const input: AST.AST = config.input.ast;
    const http = getAnn(input, httpSymbol) as { method: string; uri: string } | undefined;
    if (http?.method !== "GET") return [];
    const labels = getProps(input).flatMap((prop) => {
      const label = getAnn(prop.type, labelSymbol);
      if (label === undefined) return [];
      const member = String(prop.name);
      return [{ member, wire: typeof label === "string" ? label : member }];
    });
    return [{ name, op: op as ReadOp["op"], uri: http.uri, labels }];
  });

const layer = () =>
  Layer.mergeAll(
    FetchHttpClient.layer,
    fromApiToken({ apiToken: Redacted.make(token ?? ""), teamId: TEAM }),
    ResponseValidation.strict,
  );

/** The first list of objects in a response, if any. */
const itemsOf = (value: unknown): Record<string, unknown>[] | undefined => {
  if (Array.isArray(value)) return value as Record<string, unknown>[];
  if (value === null || typeof value !== "object") return undefined;
  for (const v of Object.values(value)) {
    if (Array.isArray(v) && (v.length === 0 || (typeof v[0] === "object" && v[0] !== null))) {
      return v as Record<string, unknown>[];
    }
  }
  return undefined;
};

const idOf = (item: Record<string, unknown>): string | undefined => {
  for (const key of ["id", "slug", "name"]) {
    const v = item[key];
    if (typeof v === "string" || typeof v === "number") return String(v);
  }
  return undefined;
};

interface SweepResult {
  readonly called: string[];
  readonly failed: string[];
  readonly empty: string[];
  readonly unresolved: string[];
  readonly expected: string[];
}

/** Call every read of a module, parents before children. */
const sweep = (module: Record<string, unknown>) =>
  Effect.gen(function* () {
    const reads = readsOf(module).filter((r) => !SKIP.has(r.name));
    const result: SweepResult = {
      called: [],
      failed: [],
      empty: [],
      unresolved: [],
      expected: [],
    };
    /** Responses by concrete URI, so each list runs once. */
    const cache = new Map<string, { ok: boolean; value?: unknown }>();
    const listsByUri = new Map(
      reads.filter((r) => !/\{[^}]+\}$/.test(r.uri)).map((r) => [r.uri, r] as const),
    );

    const call = (read: ReadOp, input: Record<string, unknown>, uri: string) =>
      Effect.gen(function* () {
        const hit = cache.get(uri);
        if (hit !== undefined) return hit;
        const exit = yield* Effect.exit(
          read.op(input).pipe(Retry.none, Effect.timeout("60 seconds"), Effect.provide(layer())),
        );
        const label = `${read.name} ${uri}`;
        result.called.push(label);
        let entry: { ok: boolean; value?: unknown };
        if (Exit.isSuccess(exit)) {
          entry = { ok: true, value: exit.value };
          const items = itemsOf(exit.value);
          if (read.name.startsWith("list") && items !== undefined && items.length === 0) {
            result.empty.push(label);
          }
          if (EXPECTED[read.name] !== undefined) {
            result.failed.push(`${label}: expected ${EXPECTED[read.name]}, got a success`);
          }
        } else {
          const error: any = exit.cause.reasons.find((r) => r._tag === "Fail")?.error ?? exit.cause;
          if (EXPECTED[read.name] !== undefined && error?._tag === EXPECTED[read.name]) {
            result.expected.push(`${label}: ${error._tag}`);
            entry = { ok: false };
            cache.set(uri, entry);
            return entry;
          }
          const detail = JSON.stringify(error?.cause ?? error?.body ?? String(error)).slice(0, 600);
          result.failed.push(`${label}: ${error?._tag} ${error?.message ?? ""} ${detail}`);
          entry = { ok: false };
        }
        cache.set(uri, entry);
        return entry;
      });

    /** The id of the first item of the collection a path parameter points into. */
    const firstId = (
      collection: string,
      wire: string,
    ): Effect.Effect<string | undefined, never, any> =>
      Effect.gen(function* () {
        // The list at the URI prefix, else a list ending in the same segment.
        const segment = collection.split("/").pop()!;
        const list =
          listsByUri.get(collection) ??
          [...listsByUri.values()].find((r) => r.uri.endsWith(`/${segment}`));
        if (list === undefined) return undefined;
        const bound = yield* bind(list);
        if (bound === undefined) return undefined;
        const response = yield* call(list, bound.input, bound.uri);
        const items = response.ok ? (itemsOf(response.value) ?? []) : [];
        // Account: read only the test team.
        const preferred =
          wire === "id" && list.uri.endsWith("/teams")
            ? items.find((i) => `t${idOf(i)}` === TEAM || idOf(i) === TEAM)
            : items[0];
        return preferred === undefined ? undefined : idOf(preferred);
      });

    /** Every path parameter of a read, or undefined when a parent list is empty. */
    const bind = (
      read: ReadOp,
    ): Effect.Effect<{ input: Record<string, unknown>; uri: string } | undefined, never, any> =>
      Effect.gen(function* () {
        const input: Record<string, unknown> = {};
        let uri = read.uri;
        const labels = [...read.labels].sort(
          (x, y) => read.uri.indexOf(`{${x.wire}}`) - read.uri.indexOf(`{${y.wire}}`),
        );
        for (const { wire } of labels) {
          // The collection the parameter points into, as a URI template.
          const collection = read.uri.slice(0, read.uri.indexOf(`{${wire}}`) - 1);
          const id = yield* firstId(collection, wire);
          if (id === undefined) return undefined;
          input[wire] = id;
          uri = uri.replace(`{${wire}}`, id);
        }
        const scoped = SCOPED[read.name];
        if (scoped !== undefined) {
          const id = yield* firstId(scoped.collection, "id");
          if (id === undefined) return undefined;
          input[scoped.member] = id;
          uri = `${uri}?${scoped.member}=${id}`;
        }
        const members: Record<string, unknown> = {};
        if (scoped !== undefined) members[scoped.member] = input[scoped.member];
        for (const { member, wire } of read.labels) members[member] = input[wire];
        return { input: members, uri };
      });

    for (const read of reads) {
      const bound = yield* bind(read);
      if (bound === undefined) {
        result.unresolved.push(read.name);
        continue;
      }
      yield* call(read, bound.input, bound.uri);
    }
    return result;
  });

const report = (api: string, result: SweepResult) => {
  console.log(
    JSON.stringify(
      {
        api,
        called: result.called.length,
        failed: result.failed,
        empty: result.empty,
        unresolved: result.unresolved,
        expected: result.expected,
      },
      null,
      2,
    ),
  );
};

const options = { tags: ["live", "sdk"], timeout: 600_000 };

for (const [api, module] of [
  ["incidents", Incidents],
  ["telemetry", Telemetry],
  ["errors", Errors],
  ["account", Account],
] as const) {
  it.live.skipIf(!enabled(api))(
    `reads every ${api} GET operation and decodes it strictly`,
    () =>
      Effect.gen(function* () {
        const result = yield* sweep(module as Record<string, unknown>);
        report(api, result);
        expect(result.called.length > 0).toEqual(true);
        expect(result.failed).toEqual([]);
      }),
    { ...options, tags: [...options.tags, `provider:betterstack:${api}`] },
  );
}
