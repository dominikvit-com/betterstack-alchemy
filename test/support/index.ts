import * as path from "node:path";
import { currentFile } from "@alchemy.run/test";
/**
 * Test support for every Better Stack suite: the mode switch, the live-spend
 * gates, the providers and SDK wired to the offline mock or the live API,
 * the mock's control surface, and deterministic names.
 *
 * ```ts
 * import * as Test from "@alchemy.run/test/Alchemy";
 * import { enabled, mock, name, providers, sdk } from "../support/index.ts";
 *
 * const { test } = Test.make({ providers: providers() });
 * ```
 *
 * Mode: `BETTERSTACK_TEST_MODE` (`bun run test` sets `offline`, `bun run
 * test:live` sets `live`); anything but `live` is offline. In live mode
 * nothing under `test/mock` is imported.
 *
 * Isolation (offline): the mock is ONE server per test process (started on
 * first use), but every test FILE talks to it with its own bearer token, and
 * the mock keeps a separate account per token: objects, the request log,
 * injected failures and knobs. A file therefore never sees another file's
 * objects, and `mock.reset()` / `mock.requests()` only touch the calling
 * file's account. Which account: `providers()` binds the file the runner is
 * collecting, and puts it (`MockAccount`) into the context of every test
 * registered with it, so `sdk()` / `mock.*` anywhere in a test body -- deep
 * async stacks, forked fibers, callbacks the runtime calls, methods passed by
 * reference -- read it from the running fiber. Outside such a test they fall
 * back to the file being collected, then to a `*.test.ts` frame on the stack,
 * else fail clearly; `forFile(import.meta.path)` binds one explicitly, and
 * `isolated(tag)` gives a test an account of its own. Tests inside one file
 * share its account: use distinct `name(...)` suffixes per test, and turn
 * knobs (`setPolls`, `configure`, `failNext`) only on an `isolated` account.
 */
import * as Test from "@alchemy.run/test/Alchemy";
import { defaultStage } from "@alchemy.run/test/Core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { providers as betterStackProviders } from "../../src/Providers.ts";
import { Credentials, DEFAULT_ENDPOINTS, type Config } from "../../src/sdk/credentials.ts";
import type { BetterStackOpContext } from "../../src/sdk/protocol.ts";
import type * as Mock from "../mock/index.ts";

// ---------------------------------------------------------------------------
// Mode and gates
// ---------------------------------------------------------------------------

export const mode: "offline" | "live" =
  process.env.BETTERSTACK_TEST_MODE === "live" ? "live" : "offline";

const liveApis = new Set(
  (process.env.BETTERSTACK_TEST_LIVE_APIS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);
const flag = (name: string) => process.env[name] === "1";

/**
 * Which suites may run. Offline: all true. Live: incidents/telemetry/errors/
 * account only when named in `BETTERSTACK_TEST_LIVE_APIS` (comma list);
 * `cloud` = `BETTERSTACK_TEST_CLOUD=1`; `cloudServer` =
 * `BETTERSTACK_TEST_CLOUD_SERVER=1`; `cloudBillable` =
 * `BETTERSTACK_TEST_CLOUD_BILLABLE=1`.
 */
export const enabled: {
  readonly incidents: boolean;
  readonly telemetry: boolean;
  readonly errors: boolean;
  readonly account: boolean;
  readonly cloud: boolean;
  readonly cloudServer: boolean;
  readonly cloudBillable: boolean;
} =
  mode === "offline"
    ? {
        incidents: true,
        telemetry: true,
        errors: true,
        account: true,
        cloud: true,
        cloudServer: true,
        cloudBillable: true,
      }
    : {
        incidents: liveApis.has("incidents"),
        telemetry: liveApis.has("telemetry"),
        errors: liveApis.has("errors"),
        account: liveApis.has("account"),
        cloud: flag("BETTERSTACK_TEST_CLOUD"),
        cloudServer: flag("BETTERSTACK_TEST_CLOUD_SERVER"),
        cloudBillable: flag("BETTERSTACK_TEST_CLOUD_BILLABLE"),
      };

// ---------------------------------------------------------------------------
// The mock (offline only; never imported live)
// ---------------------------------------------------------------------------

const mockModule: typeof Mock | undefined =
  mode === "offline" ? await import("../mock/index.ts") : undefined;

/** The availability zone offline tests use. */
export const OFFLINE_ZONE = "us-west-2a";

/** Support code (never a test file): its frames are skipped when finding the caller. */
const isSupportFrame = (file: string) =>
  /[\\/]test[\\/](support|mock)[\\/]/.test(file) && !/\.test\.tsx?$/.test(file);

/** Source paths in a stack trace: POSIX, Windows (`C:\\…`) and `file://` URLs. */
const FRAME = /(?:file:\/\/\/?)?((?:[A-Za-z]:[\\/]|\/)[^():\n]+?\.[cm]?tsx?):\d+:\d+/g;

/**
 * The mock account a test file uses. `providers()` puts it into the context of
 * every test registered with it (the runner knows the file it collects), so
 * `sdk()` / `mock.*` called anywhere inside a test body -- a helper, a
 * callback, a forked fiber -- find it on the running fiber, with no stack scan.
 */
export class MockAccount extends Context.Service<MockAccount, string>()(
  "betterstack-alchemy/test/MockAccount",
) {}

/** The account of the running fiber's test, if it was registered through `providers()`. */
const fiberAccount = (): string | undefined => {
  const fiber = Fiber.getCurrent();
  if (fiber === undefined) return undefined;
  const found = Context.getOption(fiber.context, MockAccount);
  return Option.isSome(found) ? found.value : undefined;
};

/** The first `*.test.ts(x)` frame of the current stack (a last resort: JSC elides tail-call frames). */
const stackFile = (): string | undefined => {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 500;
  const stack = new Error().stack ?? "";
  Error.stackTraceLimit = limit;
  const files = [...stack.matchAll(FRAME)].map((m) => m[1]!.replace(/\\/g, "/"));
  return files.find(
    (f) => /\.test\.tsx?$/.test(f) && !isSupportFrame(f) && !f.includes("/node_modules/"),
  );
};

/**
 * The calling test's account: the running fiber's (bound at registration),
 * else the file the runner is collecting, else a `*.test.ts` frame on the
 * stack. Never a guess: none of them is a clear error.
 */
const callerFile = (): string => {
  const bound = fiberAccount();
  if (bound !== undefined) return bound;
  const collecting = currentFile();
  if (collecting !== undefined) return path.resolve(collecting).replace(/\\/g, "/");
  const fromStack = stackFile();
  if (fromStack !== undefined) return fromStack;
  throw new Error(
    "test/support: can't tell which mock account to use: this code runs outside a test " +
      "registered with `Test.make({ providers: providers() })` and outside test collection. " +
      "Bind it explicitly: `const here = forFile(import.meta.path)` at the top of the test " +
      "file, then `here.mock.…` / `here.sdk(…)`.",
  );
};

const tokenFor = (file: string): string => {
  const relative = file.replace(/\\/g, "/").replace(/^.*?\/test\//, "test/");
  return `mock-${relative.replace(/[^A-Za-z0-9]+/g, "-")}`;
};

const offlineConfig = (token: string): Effect.Effect<Config> =>
  Effect.sync(() => {
    const server = mockModule!.mockServer();
    server.tenant(token);
    return {
      apiToken: Redacted.make(token),
      teamId: undefined,
      endpoints: server.endpoints(),
      availabilityZone: OFFLINE_ZONE,
    };
  });

const liveConfig: Effect.Effect<Config> = Effect.suspend(() => {
  const apiToken = process.env.BETTERSTACK_API_TOKEN;
  if (!apiToken) {
    return Effect.die(
      new Error("BETTERSTACK_TEST_MODE=live needs BETTERSTACK_API_TOKEN in the environment"),
    );
  }
  const teamId = process.env.BETTERSTACK_TEAM_ID;
  const zone = process.env.BETTERSTACK_AVAILABILITY_ZONE;
  return Effect.succeed<Config>({
    apiToken: Redacted.make(apiToken),
    teamId: teamId === "" ? undefined : teamId,
    endpoints: DEFAULT_ENDPOINTS,
    availabilityZone: zone === "" ? undefined : zone,
  });
});

/** The SDK credentials for the calling test file. Nothing is resolved until the first API call. */
const credentials = (file: () => string): Layer.Layer<Credentials> =>
  // Live, every file uses the one live account: no file is resolved at all.
  Layer.succeed(Credentials, mode === "offline" ? offlineConfig(tokenFor(file())) : liveConfig);

// ---------------------------------------------------------------------------
// Providers, SDK and the mock's control surface
// ---------------------------------------------------------------------------

type Tenant = Mock.Tenant;
type ApiName = Mock.ApiName;

/** The calling file at registration (the runner knows it), else from the stack. */
const registeringFile = (): string => {
  const file = currentFile();
  return file !== undefined ? path.resolve(file).replace(/\\/g, "/") : callerFile();
};

/** `providers`, `sdk` and `mock` for the test file `file()` names. */
const bind = (file: () => string) => {
  const tenant = (): Tenant => {
    if (mockModule === undefined) {
      throw new Error(
        'mock.* is offline only: this suite runs live (BETTERSTACK_TEST_MODE=live); guard it with `mode === "offline"`',
      );
    }
    return mockModule.mockServer().tenant(tokenFor(file()));
  };
  return {
    providers: () => {
      const base = betterStackProviders().pipe(Layer.provide(credentials(file)));
      // Offline, the account rides in every registered test's context (see MockAccount).
      return mode === "offline" ? Layer.merge(base, Layer.succeed(MockAccount, file())) : base;
    },
    sdk: <A, E>(effect: Effect.Effect<A, E, BetterStackOpContext>): Effect.Effect<A, E> => {
      // Resolved when called (inside the test's fiber), not when the effect runs.
      const account = mode === "offline" ? file() : "live";
      return effect.pipe(
        Effect.provide(
          Layer.mergeAll(
            FetchHttpClient.layer,
            credentials(() => account),
          ),
        ),
      );
    },
    mock: {
      /** Forget every object, recorded request, injected failure and knob (optionally set knobs). */
      reset: (options?: Partial<Mock.MockOptions>): void => tenant().reset(options),
      /** Change knobs (polls, goneReads, reservedCreates, rejectUnknownFields, semanticValidation, ...). */
      configure: (options: Partial<Mock.MockOptions>): void => tenant().configure(options),
      /** Async provisioning: GETs answering the in-progress state, for every `x-wait` or per operationId. */
      setPolls: (polls: number | Record<string, number>): void => tenant().setPolls(polls),
      /** Recorded requests (method, path, query, body, api, operationId, verb, resource, status). */
      requests: (filter?: Mock.RequestFilter): Mock.RecordedRequest[] => tenant().requests(filter),
      /** A sequence number for `requests({ since })`: "this redeploy made zero writes". */
      mark: (): number => tenant().mark(),
      /** The stored object, or undefined. `attributes` are the wire (snake_case) attributes. */
      get: (api: ApiName, resource: string, id: string): Mock.MockRecord | undefined =>
        tenant().get(api, resource, id),
      /** Every stored object of a resource (deleted-but-answering ones flagged `deleted`). */
      all: (api: ApiName, resource: string): Mock.MockRecord[] => tenant().all(api, resource),
      /** Place an object as if it existed (take-over resources, out-of-band state). */
      seed: (
        api: ApiName,
        resource: string,
        attrs: Record<string, unknown>,
        options?: Mock.SeedOptions,
      ): { id: string } => tenant().seed(api, resource, attrs, options),
      /** Answer the next matching request(s) with a status + body, or delay it. */
      failNext: (match: Mock.FailureMatch, response: Mock.InjectedResponse): void =>
        tenant().failNext(match, response),
      /** Delete an object out of band. */
      remove: (api: ApiName, resource: string, id: string): void =>
        tenant().remove(api, resource, id),
      /** Change an object's attributes out of band (drift). */
      update: (api: ApiName, resource: string, id: string, attrs: Record<string, unknown>): void =>
        tenant().update(api, resource, id, attrs),
      /** Let time pass: pending waits settle and deletes in progress finish. */
      settle: (): void => tenant().settle(),
      /** What a Telemetry source's ingesting host received (logs, metrics, OTLP requests). */
      ingested: (sourceId: string): Mock.Ingested => tenant().ingested(sourceId),
      /** The pings an Incidents heartbeat's URL received (kind, exit code, output, time). */
      heartbeatPings: (heartbeatId: string): Mock.HeartbeatPing[] =>
        tenant().heartbeatPings(heartbeatId),
      /** The mock's base URL and per-API endpoints. */
      endpoints: () => {
        if (mockModule === undefined) throw new Error("mock.endpoints() is offline only");
        return mockModule.mockServer().endpoints();
      },
    },
  };
};

const caller = bind(callerFile);

/**
 * `BetterStack.providers()` wired to the mock (offline) or to
 * `BETTERSTACK_API_TOKEN` / `BETTERSTACK_TEAM_ID` /
 * `BETTERSTACK_AVAILABILITY_ZONE` (live). Pass to
 * `Test.make({ providers: providers() })`.
 */
export const providers = () => bind(registeringFile).providers();

/** Run an SDK effect with the same credentials (and an HttpClient), for out-of-band verification. */
export const sdk: <A, E>(effect: Effect.Effect<A, E, BetterStackOpContext>) => Effect.Effect<A, E> =
  caller.sdk;

/**
 * Offline only (throws in live mode): inspect and steer the mock, for the
 * calling test file's account. Resource names are the API's (`monitor`,
 * `firewall_rule`, the operationId without its verb) or the catalog's
 * (`Monitor`, `Incidents.Monitor`, `BetterStack.Incidents.Monitor`).
 */
export const mock = caller.mock;

/**
 * A mock account of its own, for a test that turns a knob (`setPolls`,
 * `configure`, `failNext`, `reset`): tests in one file run CONCURRENTLY and
 * knobs are per account, so a knob turned on the file's account leaks into
 * its other tests. Offline the account is `<file>#<tag>`; live it is the one
 * live account. Its `test` is a `Test.make` on its own providers:
 *
 * ```ts
 * const slow = isolated("slow");
 * slow.test.provider("a create that never settles times out", (stack) =>
 *   Effect.gen(function* () { slow.mock.setPolls({ create_postgres: 1_000_000 }); ... }));
 * ```
 */
type Bound = ReturnType<typeof bind>;
type IsolatedTest = ReturnType<typeof Test.make>["test"];

export const isolated = (
  tag: string,
  options: { readonly adopt?: boolean } = {},
): Bound & { readonly test: IsolatedTest } => {
  const file = mode === "offline" ? callerFile() : "live";
  const bound = bind(() => `${file}#${tag}`);
  return {
    ...bound,
    test: Test.make({ providers: bound.providers(), ...options }).test as IsolatedTest,
  };
};

/**
 * `providers` / `sdk` / `mock` bound to one test file's account explicitly,
 * for helpers the Effect runtime calls with no test-file frame on the
 * stack: `const t = forFile(import.meta.path)`.
 */
export const forFile = (file: string) => {
  const resolved = path
    .resolve(file.replace(/^file:\/\/\/?(?=[A-Za-z]:)/, "").replace(/^file:\/\//, ""))
    .replace(/\\/g, "/");
  return bind(() => resolved);
};

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

// The runner's own default (`ALCHEMY_TEST_STAGE`, else `test_$USER`; a linked worktree gets its own).
const stage = defaultStage()
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "");

/**
 * Deterministic, collision-free names: `name("monitor")` ->
 * "alchemy-test-<stage>-monitor". Stable across reruns (a rerun reconciles
 * instead of duplicating), lowercase `[a-z0-9-]`, safe as a Cloud slug. The
 * suffix must be unique across the whole suite: prefix it with the
 * resource (`name("monitor-http")`).
 */
export const name = (suffix: string): string =>
  `alchemy-test-${stage}-${suffix}`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/-$/, "");
