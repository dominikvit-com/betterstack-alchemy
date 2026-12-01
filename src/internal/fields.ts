/**
 * Field-level helpers shared by every resource provider: which members an SDK
 * operation takes (read from its generated input schema, so no resource
 * lists its fields by hand), and value comparison that sees through
 * `Redacted` and ignores `undefined` members.
 */
import { getProps } from "@distilled.cloud/core/protocol-http";
import * as Redacted from "effect/Redacted";
import type * as AST from "effect/SchemaAST";

/** Anything carrying a generated input schema: every SDK operation. */
export interface HasInputSchema {
  readonly input: { readonly ast: AST.AST };
}

const membersCache = new WeakMap<AST.AST, ReadonlySet<string>>();

/** The camelCase input members of an SDK operation (path, query and body alike). */
export const membersOf = (operation: HasInputSchema): ReadonlySet<string> => {
  const ast = operation.input.ast;
  let members = membersCache.get(ast);
  if (members === undefined) {
    members = new Set(getProps(ast).map((prop) => String(prop.name)));
    membersCache.set(ast, members);
  }
  return members;
};

/** `value` with every `Redacted` revealed, for comparison only. */
const reveal = (value: unknown): unknown => {
  if (Redacted.isRedacted(value)) return Redacted.value(value);
  if (Array.isArray(value)) return value.map(reveal);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, reveal(v)]),
    );
  }
  return value;
};

/**
 * Structural equality for prop values: `Redacted` compares by what it holds,
 * object key order and `undefined` members don't matter, `null` is a value.
 */
export const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(reveal(a) ?? null) === JSON.stringify(reveal(b) ?? null);

/** The members of `source` named in `keys` whose value is not `undefined`. */
export const pick = (
  source: Record<string, unknown> | undefined,
  keys: Iterable<string>,
): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  if (source === undefined) return out;
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
};

/** `source` without the members named in `keys`. */
export const omit = (
  source: Record<string, unknown>,
  keys: Iterable<string>,
): Record<string, unknown> => {
  const drop = new Set(keys);
  return Object.fromEntries(Object.entries(source).filter(([key]) => !drop.has(key)));
};

/**
 * The fields a Cloud validation error (`422`) rejects: the keys of its
 * structured `error.details` (`{ slug: ["has already been taken"] }`).
 * Structured data, not the message: use it to tell which field failed.
 */
export const rejectedFields = (error: { readonly body?: unknown }): ReadonlyArray<string> => {
  const body = error.body;
  if (body === null || typeof body !== "object") return [];
  const details = (body as { error?: { details?: unknown } }).error?.details;
  return details !== null && typeof details === "object" ? Object.keys(details) : [];
};

/**
 * Subset comparison for settings the API merges, or answers richer than it
 * takes them: `want` (what the config declares) matches `have` (the live
 * value) when every member `want` declares matches, recursively. Members
 * `want` leaves out are ignored (the API keeps or fills them), list items
 * compare position by position (same length; each item a subset), and a
 * member the live value omits — write-only, like `customBucket.secretAccessKey`
 * — is compared against `previous` (the previous deploy's props) instead.
 */
export const subsetMatches = (want: unknown, have: unknown, previous?: unknown): boolean => {
  if (want === undefined) return true;
  if (have === undefined) return previous !== undefined && subsetMatches(want, previous);
  if (Redacted.isRedacted(want) || Redacted.isRedacted(have)) return same(want, have);
  if (Array.isArray(want)) {
    if (!Array.isArray(have) || have.length !== want.length) return false;
    const before = Array.isArray(previous) ? previous : [];
    return want.every((item, i) => subsetMatches(item, have[i], before[i]));
  }
  if (want !== null && typeof want === "object") {
    if (have === null || typeof have !== "object" || Array.isArray(have)) return false;
    const live = have as Record<string, unknown>;
    const before =
      previous !== null && typeof previous === "object"
        ? (previous as Record<string, unknown>)
        : undefined;
    return Object.entries(want as Record<string, unknown>).every(([key, value]) =>
      subsetMatches(value, live[key], before?.[key]),
    );
  }
  return same(want, have);
};

/** An in-place `matches` that compares against the previous deploy's props only. */
export const matchesPrevious = (desired: unknown, _live: unknown, previous: unknown): boolean =>
  same(desired, previous);

/** The variables Telemetry adds to every dashboard and exploration. */
export const BUILT_IN_VARIABLES: ReadonlySet<string> = new Set([
  "time",
  "start_time",
  "end_time",
  "source",
]);

const variableName = (variable: unknown): string | undefined => {
  const name = (variable as { name?: unknown } | null)?.name;
  return typeof name === "string" ? name : undefined;
};

/**
 * An in-place `matches` for Telemetry `variables`: each declared variable matches the live
 * one with its name ({@link subsetMatches}), and the live list holds no other variable but
 * the built-ins ({@link BUILT_IN_VARIABLES}). Without a live list, the previous props.
 */
export const variablesMatch = (desired: unknown, live: unknown, previous: unknown): boolean => {
  if (!Array.isArray(desired)) return same(desired, live ?? previous);
  if (!Array.isArray(live)) return same(desired, previous);
  const declared = new Set(desired.map(variableName));
  const before = Array.isArray(previous) ? previous : [];
  return (
    desired.every((want) => {
      const name = variableName(want);
      const have = live.find((v) => variableName(v) === name);
      return (
        have !== undefined &&
        subsetMatches(
          want,
          have,
          before.find((v) => variableName(v) === name),
        )
      );
    }) &&
    live.every((v) => {
      const name = variableName(v);
      return name !== undefined && (declared.has(name) || BUILT_IN_VARIABLES.has(name));
    })
  );
};
