/**
 * `Cloud.Service` type-level DX: the class form infers its props and shape,
 * the async form captures its `env` literal for `InferEnv`, and invalid props
 * don't compile. Checked by `tsc` (`bun run typecheck`); the runtime test only
 * makes the file part of the suite.
 */
import { expect, it } from "@alchemy.run/test";
import { ServerHost } from "alchemy/Runtime/Process";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as BetterStack from "../../src/index.ts";
import type Api from "./fixtures/service/api.ts";
import type { Ping, PingEnv } from "./fixtures/service/async-stack.ts";
import { Box } from "./fixtures/service/shared.ts";

type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const check = <T extends true>(): T => true as T;

// InferEnv: every declared env entry is a string, whatever its declared type.
check<Equals<PingEnv, { readonly GREETING: string; readonly COUNT: string }>>();
check<
  Equals<
    BetterStack.Cloud.InferEnv<{ A: number; B: boolean }>,
    { readonly A: string; readonly B: string }
  >
>();

// The async form returns a Service whose props keep the env literal.
type PingService = Effect.Success<typeof Ping>;
check<
  Equals<PingService["Props"]["env"], { readonly GREETING: "pong"; readonly COUNT: 3 } | undefined>
>();
check<Equals<PingService["Type"], "BetterStack.Cloud.Service">>();

// The class form: attributes as on Hetzner, plus ipv6, zone and volumes.
type ApiAttributes = BetterStack.Cloud.ServiceAttributes;
check<Equals<ApiAttributes["url"], string | undefined>>();
check<Equals<ApiAttributes["port"], number>>();
check<Equals<ApiAttributes["unitName"], string>>();
check<Equals<ApiAttributes["code"], { hash: string }>>();
check<Equals<ApiAttributes["serverId"], string>>();
// The class carries its logical id.
check<Equals<(typeof Api)["LogicalId"], "Api">>();

// Props accept the server resource or its module-scope declaration.
export const ok = Effect.gen(function* () {
  const server = yield* Box;
  yield* BetterStack.Cloud.Service("A", { server, main: "./a.ts" });
  yield* BetterStack.Cloud.Service("B", { server: Box, main: "./b.ts", port: 8080 });
  yield* BetterStack.Cloud.Service("C", { server: Box, context: "./c", platform: "linux/arm64" });
});

export class Typed extends BetterStack.Cloud.Service<Typed>()(
  "Typed",
  { server: Box, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    // A Service implementation may yield ServerHost (background loops).
    const host = yield* ServerHost;
    yield* host.run(Effect.void);
    return { fetch: Effect.succeed(HttpServerResponse.text("ok")) };
  }),
) {}

export const invalid = Effect.gen(function* () {
  // @ts-expect-error `server` is required
  yield* BetterStack.Cloud.Service("NoServer", { main: "./a.ts" });
  // @ts-expect-error `port` is a number
  yield* BetterStack.Cloud.Service("BadPort", { server: Box, main: "./a.ts", port: "3000" });
  // @ts-expect-error `platform` is linux/amd64 or linux/arm64
  yield* BetterStack.Cloud.Service("BadPlatform", { server: Box, context: ".", platform: "x86" });
});

// MountVolume hands back the path and device.
export const mounted = Effect.gen(function* () {
  const volume = yield* BetterStack.Cloud.Volume("v", { serverId: "1", sizeGb: 1, format: "ext4" });
  const mount = yield* BetterStack.Cloud.MountVolume(volume, { path: "/data" });
  check<Equals<typeof mount, BetterStack.Cloud.MountedVolume>>();
  return mount.path;
}).pipe(Effect.provide(BetterStack.Cloud.MountVolumeLive));

it(
  "Cloud.Service types compile (checked by tsc)",
  () => {
    expect(check<true>()).toBe(true);
  },
  { tags: ["provider:betterstack:cloud", "unit"] },
);
