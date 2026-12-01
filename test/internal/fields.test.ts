/** `subsetMatches`: the comparison behind `crud`'s `compare: { prop: "subset" }`. */
import { expect, it } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { subsetMatches } from "../../src/internal/fields.ts";

const options = { tags: ["unit", "provider:betterstack:internal"], timeout: 10_000 };

it.effect(
  "declared members must match; members the live value adds are ignored",
  () =>
    Effect.sync(() => {
      expect(subsetMatches({ a: 1 }, { a: 1, b: 2 })).toBe(true);
      expect(subsetMatches({ a: 1 }, { a: 2, b: 2 })).toBe(false);
      expect(subsetMatches({ n: { x: true } }, { n: { x: true, y: false } })).toBe(true);
    }),
  options,
);

it.effect(
  "lists compare item by item, same length",
  () =>
    Effect.sync(() => {
      const live = [
        { id: 1, type: "note", text: "a", createdAt: "t" },
        { id: 2, type: "note", text: "b", createdAt: "t" },
      ];
      expect(subsetMatches([{ text: "a" }, { text: "b" }], live)).toBe(true);
      expect(subsetMatches([{ text: "b" }, { text: "a" }], live)).toBe(false);
      expect(subsetMatches([{ text: "a" }], live)).toBe(false);
    }),
  options,
);

it.effect(
  "a member the live value omits (write-only) compares against the previous props",
  () =>
    Effect.sync(() => {
      const want = { endpoint: "e", secretAccessKey: Redacted.make("s1") };
      const live = { endpoint: "e" };
      expect(
        subsetMatches(want, live, { endpoint: "e", secretAccessKey: Redacted.make("s1") }),
      ).toBe(true);
      expect(
        subsetMatches(want, live, { endpoint: "e", secretAccessKey: Redacted.make("s0") }),
      ).toBe(false);
      expect(subsetMatches(want, live, undefined)).toBe(false);
    }),
  options,
);
