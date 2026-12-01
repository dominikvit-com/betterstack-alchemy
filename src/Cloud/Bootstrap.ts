// Adapted from @alchemy.run/hetzner@2.0.0-beta.87 (Apache-2.0), src/Bootstrap.ts; modified.
/**
 * Process bootstrap for `Cloud.Service` (a Node process serving the bundled
 * Effect program), ported from `@alchemy.run/hetzner/Bootstrap`.
 * The generated entry imports this module and the user's `main`, nothing
 * else — see `alchemy/Runtime/Bootstrap` for why.
 *
 * Published source-only (`betterstack-alchemy/Cloud/Bootstrap` resolves to
 * `src/Cloud/Bootstrap.ts` under every condition), so the deploying
 * machine's Rolldown compiles it into the bundle together with the user's
 * program.
 */
// The module, not the package barrel: the barrel also re-exports `NodeRedis`,
// whose optional `redis` peer a Service doesn't have.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { NodeHttpServer } from "alchemy/Http";
import { reifyBoundConfigProvider } from "alchemy/Runtime";
import {
  entrypointLayer,
  resolveProgram,
  runProcess,
  stackFromEnv,
} from "alchemy/Runtime/Bootstrap";
import { ManagedHttpShutdown } from "alchemy/Runtime/ManagedHttpShutdown";
import * as ConfigProvider from "effect/ConfigProvider";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

/** The shutdown budget the unit sets (`ALCHEMY_SHUTDOWN_TIMEOUT_MS`), matching its `TimeoutStopSec`. */
export const SHUTDOWN_TIMEOUT_ENV = "ALCHEMY_SHUTDOWN_TIMEOUT_MS";

/**
 * Resolve the bundled program (the runners registered via `host.run` /
 * serve) and run it with a Node HTTP server bound to `PORT`, so the
 * returned `{ fetch }` handler is actually served and `host.run` loops
 * stay alive.
 *
 * Graceful stop (`systemctl stop`/`restart`, both SIGTERM): with
 * `ALCHEMY_SHUTDOWN_TIMEOUT_MS` set (the unit sets it, and a matching
 * `TimeoutStopSec`), alchemy's managed shutdown runs the process: on
 * SIGTERM/SIGINT the server stops accepting, in-flight requests finish
 * (connections are closed at 80% of the budget), `host.run` loops are
 * interrupted, and then the program's scope closes, so init-level finalizers
 * (log shipping, OTLP exporters) flush before the process exits 0 (exit 1 at
 * 90% of the budget if cleanup hangs). The same structure as the published
 * Fly bootstrap. Without the variable, the Hetzner behaviour: no handler.
 */
export const bootstrap = (entrypoint: unknown): Promise<void> => {
  const platform = Layer.mergeAll(
    NodeServices.layer,
    FetchHttpClient.layer,
    SecureRandom.layerWebCrypto,
    Logger.layer([Logger.consolePretty()]),
  );

  const services = entrypointLayer(entrypoint).pipe(
    Layer.provideMerge(stackFromEnv),
    Layer.provideMerge(NodeHttpServer({ hostname: "0.0.0.0" })),
    Layer.provideMerge(platform),
    Layer.provideMerge(
      Layer.succeed(
        ConfigProvider.ConfigProvider,
        reifyBoundConfigProvider(ConfigProvider.fromEnv(), process.env),
      ),
    ),
  );

  const program = Effect.gen(function* () {
    const managed = yield* Effect.serviceOption(ManagedHttpShutdown);
    if (Option.isNone(managed)) {
      return yield* resolveProgram("program").pipe(Effect.provide(services), Effect.scoped);
    }
    // A finished response leaves its keep-alive connection open until Node's
    // 5 s idle timeout, which holds the server's close (and so the exit) that
    // long. While stopping, close connections as soon as they go idle.
    const { servers } = managed.value;
    const closeIdle = () => {
      const timer = setInterval(() => {
        for (const server of servers) server.closeIdleConnections();
      }, 100);
      timer.unref();
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.once("SIGTERM", closeIdle);
        process.once("SIGINT", closeIdle);
      }),
      () =>
        Effect.sync(() => {
          process.off("SIGTERM", closeIdle);
          process.off("SIGINT", closeIdle);
        }),
    ).pipe(Scope.provide(managed.value.dependencies));
    // Initializer dependencies outlive both run finalizers and HTTP responses.
    const context = yield* Layer.buildWithScope(services, managed.value.dependencies);
    return yield* resolveProgram("program").pipe(
      Effect.provideContext(context),
      Scope.provide(managed.value.dependencies),
    );
  });

  const timeout = process.env[SHUTDOWN_TIMEOUT_ENV];
  return runProcess("Better Stack Cloud service", program, {
    managedHttpShutdownTimeoutMs:
      timeout === undefined || timeout === ""
        ? undefined
        : /^\d+$/.test(timeout)
          ? Number(timeout)
          : Number.NaN,
  });
};
