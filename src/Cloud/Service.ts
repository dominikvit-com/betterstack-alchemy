// Adapted from @alchemy.run/hetzner@2.0.0-beta.87 (Apache-2.0), src/Service.ts; modified.
import { DockerLive } from "@alchemy.run/docker/Docker";
import {
  buildImageArchive,
  hashImageArchive,
  type ImageArchiveSource,
} from "@alchemy.run/docker/ImageArchive";
import * as Bundle from "alchemy/Bundle/Bundle";
import { diffBindings, havePropsChanged, isResolved } from "alchemy/Diff";
import type { InputProps } from "alchemy/Input";
import { createPhysicalName } from "alchemy/PhysicalName";
import { Platform, type Main, type PlatformIdentity, type PlatformProps } from "alchemy/Platform";
import * as Provider from "alchemy/Provider";
import { Resource, type ResourceBinding } from "alchemy/Resource";
import type { ServerHost } from "alchemy/Runtime/Process";
import { Stack } from "alchemy/Stack";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";
import * as Semaphore from "effect/Semaphore";
import { budgetsFor, type WaitBudget } from "../internal/budget.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";
import {
  appDirOf,
  classifyExit,
  collectBindingState,
  composeEnv,
  containerEnvFile,
  createCloudHostedSupport,
  createCloudHostRuntimeContext,
  dockerScript,
  ensureAttached,
  healthScript,
  mountScript,
  nodeScript,
  removeScript,
  renderImageUnit,
  renderUnit,
  startImageScript,
  startScript,
  systemdEnvFile,
  toolsScript,
  unmountScript,
  waitForSsh,
  ServiceStepTimeout,
  type BoundVolume,
  type CloudBuildOptions,
  type CloudHostRuntimeContext,
} from "./hosted.ts";
import { isValidMountPath, MountPathInvalid, type ServiceBinding } from "./MountVolume.ts";
import type { Server } from "./Server.ts";
import {
  openSshClient,
  shellQuote,
  sshHostOf,
  SshConnector,
  type SshConnect,
  type SshServices,
  type SshSession,
} from "./Ssh.ts";

export {
  InvalidEnvKey,
  MountVolumeError,
  ServiceHostSetupFailed,
  ServiceNotHealthy,
  ServiceStepTimeout,
  type CloudBuildOptions,
} from "./hosted.ts";

const TYPE = "BetterStack.Cloud.Service";

/**
 * A resource-valued prop: the resource itself, or an Effect that produces
 * it (so `yield* Server(...)` and a module-scope `Server(...)` both type-check).
 */
type Ref<T> = T | Effect.Effect<T, never, Providers>;

/** Props of {@link Service}. */
export interface ServiceProps<
  Env extends Record<string, any> = Record<string, any>,
> extends PlatformProps {
  /**
   * The `Cloud.Server` this Service runs on: the resource, or an Effect that
   * produces it (a module-scope `Cloud.Server(...)` declaration). The server
   * must have Alchemy's deploy key (the default `bootstrap: true`); a server
   * with its own `userData` works too, and the deploy installs Node.js over
   * SSH when it is missing. Changing the server replaces the Service.
   */
  server: Ref<Server>;
  /**
   * Module entrypoint, usually `import.meta.url`. Bundled with Rolldown
   * into one ESM file and run by `node` under systemd. Set this or
   * {@link context}.
   */
  main?: string;
  /**
   * A Docker build context the Service runs as a container instead of a
   * bundled `main`: built on the deploying machine for {@link platform},
   * copied over SSH, loaded into Docker (installed if missing) and run under
   * systemd on the host network. The image's own `CMD` runs, with
   * {@link env}. Set this or {@link main}.
   */
  context?: string;
  /**
   * The Dockerfile for {@link context}, relative to it unless absolute.
   * @default "Dockerfile"
   */
  dockerfile?: string;
  /**
   * The platform a {@link context} image is built for.
   * @default "linux/amd64"
   */
  platform?: "linux/amd64" | "linux/arm64";
  /**
   * Port the HTTP server listens on. Written to `PORT`, gates the deploy on
   * `GET http://127.0.0.1:<port>/health`, and builds the `url` attribute.
   * Leave it out for a background Service (the bootstrap still serves a
   * returned `fetch` on 3000, without the health gate).
   *
   * @default 3000
   */
  port?: number;
  /**
   * Named export of `main` to run.
   *
   * @default "default"
   */
  handler?: string;
  /**
   * Environment variables of the process, written to the unit's
   * `EnvironmentFile` (mode 0600 under `/opt/<unitName>/env`). Values may be
   * strings, `Redacted` secrets (written in clear text to that file only,
   * never to logs or attributes), Outputs of other resources, or anything
   * JSON-serializable. Merged after binding-injected env and Alchemy's own
   * (`ALCHEMY_STACK_NAME`, `ALCHEMY_STAGE`, `PORT`), so these win.
   */
  env?: Env;
  /**
   * Bundler configuration for `main`: rolldown `input`/`output` overrides,
   * pure-annotation options (`pure`), and `install` for packages that must
   * ship as real `node_modules` (installed with `npm` on the server).
   */
  build?: CloudBuildOptions;
  /**
   * Extra local files or directories packed into the unit's archive next to
   * the entry (e.g. static assets). Hashed into `code.hash`, so a change
   * redeploys. `destination` is relative to `/opt/<unitName>/`.
   */
  extraFiles?: ReadonlyArray<{ source: string; destination: string }>;
  /**
   * `main` is an already-built Node program (a framework's server output):
   * copy it and {@link extraFiles} as they are instead of bundling.
   * `Cloud.Website.*` sets it.
   *
   * @default false
   */
  prebuilt?: boolean;
}

/** Attributes of {@link Service}. */
export interface ServiceAttributes {
  /** ID of the `Cloud.Server` the unit runs on. */
  serverId: string;
  /** Zone the server lives in. */
  availabilityZone: string | undefined;
  /** The server's public IPv4, if it has one. */
  ipv4: string | undefined;
  /** The server's public IPv6, if it has one. */
  ipv6: string | undefined;
  /** Port the process listens on. */
  port: number;
  /** `http://<ipv4>:<port>` (or `http://[<ipv6>]:<port>` on an IPv6-only server). */
  url: string | undefined;
  /** systemd unit name (`<unitName>.service`, files under `/opt/<unitName>`). */
  unitName: string;
  /** Content hash of the deployed program (bundle + extra files, or the image's inputs). */
  code: { hash: string };
  /** Volumes this Service mounted (from `Cloud.MountVolume`). */
  volumes: Array<{ volumeId: string; path: string }>;
}

export type Service<Env extends Record<string, any> = Record<string, any>> = Resource<
  "BetterStack.Cloud.Service",
  ServiceProps<Env>,
  ServiceAttributes,
  ServiceBinding,
  Providers
>;

export const isService = (value: unknown): value is Service =>
  typeof value === "object" &&
  value !== null &&
  (value as { Type?: string }).Type === "BetterStack.Cloud.Service";

/** What a Service's implementation may `yield*` besides the platform services: `ServerHost` (`run`). */
export type ServiceServices = ServerHost;

/** What a Service's implementation returns: `{ fetch }` for an HTTP Service, nothing for a background one. */
export type ServiceShape = Main<ServiceServices>;

export type ServiceRuntimeContext = CloudHostRuntimeContext;

/**
 * Your own code on a Better Stack Cloud server: an Effect program Alchemy
 * bundles with Rolldown, copies over SSH to a {@link Server}, and runs as a
 * systemd unit with `Restart=always`. HTTP Services (`fetch`, gated on
 * `/health` at deploy), background Services (`ServerHost.run`), `env` and
 * `Config`, several Services per server, volumes through
 * `Cloud.MountVolume`, a container form (`context`) and an async form (a
 * plain `fetch(request, env)` handler). The port of `@alchemy.run/hetzner`'s
 * `Service`: switching providers is changing the import and the server.
 *
 * @see https://betterstack.com/docs/cloud/servers/
 *
 * ### Declaring a Service
 * A Service is a class: an id, the infrastructure props, and the program.
 * `server` is the machine (a `Cloud.Server`, or the module-scope
 * declaration of one); `main: import.meta.url` makes this file the bundle's
 * entry; `port` is written to `PORT`. Returning `fetch` boots an HTTP server
 * on that port. The resolved Service exposes `url`, `port`, `unitName`,
 * `serverId`, `ipv4`/`ipv6` and the bundle's `code.hash`.
 *
 * **Example:** An HTTP Service
 * ```typescript
 * // src/server.ts
 * export const Box = BetterStack.Cloud.Server("Box", {
 *   serverType: "AM1",
 *   image: "ubuntu-26-04",
 * });
 *
 * // src/api.ts
 * export default class Api extends BetterStack.Cloud.Service<Api>()(
 *   "Api",
 *   { server: Box, main: import.meta.url, port: 3000 },
 *   Effect.gen(function* () {
 *     return {
 *       fetch: Effect.gen(function* () {
 *         const request = yield* HttpServerRequest;
 *         if (new URL(request.url, "http://x").pathname === "/health") {
 *           return yield* HttpServerResponse.json({ ok: true });
 *         }
 *         return HttpServerResponse.text("hello");
 *       }),
 *     };
 *   }),
 * ) {}
 *
 * // alchemy.run.ts
 * const api = yield* Api;
 * // api.url === "http://<server ipv4>:3000"
 * ```
 *
 * ### What a deploy does
 * One SSH session as `root` with the server's Alchemy-managed deploy key:
 *
 * 1. Bundle `main` with Rolldown into one ESM file, `index.mjs`. A generated
 *    entry imports only `betterstack-alchemy/Cloud/Bootstrap` and your
 *    module; the bootstrap wires the Node HTTP server, logging, and
 *    `Config` from the environment.
 * 2. Wait for SSH, then for cloud-init (`cloud-init status --wait`: the
 *    server's bootstrap installs Node.js), install `curl`/`unzip` if
 *    missing, and Node.js 26 from NodeSource if missing or older (a server
 *    with its own `userData` has none).
 * 3. Attach and mount any bound volumes (see "Volumes").
 * 4. Copy `bundle.zip`, the env file and the unit, unpack into
 *    `/opt/<unitName>/`, `systemctl daemon-reload`, `enable --now`,
 *    `restart`. The unit:
 *
 *    ```ini
 *    [Service]
 *    Type=simple
 *    WorkingDirectory=/opt/<unitName>
 *    EnvironmentFile=-/opt/<unitName>/env
 *    Environment=HOST=0.0.0.0
 *    Environment=ALCHEMY_SHUTDOWN_TIMEOUT_MS=30000
 *    ExecStart=/usr/bin/env node /opt/<unitName>/index.mjs
 *    KillSignal=SIGTERM
 *    TimeoutStopSec=30
 *    Restart=always
 *    RestartSec=5
 *    ```
 *
 * 5. Wait until the unit is active and, when `port` is set,
 *    `http://127.0.0.1:<port>/health` answers 2xx (60 seconds, polled every
 *    2). Otherwise the deploy fails with `ServiceNotHealthy`, whose message
 *    holds `systemctl status` and the unit's last 80 journal lines.
 *
 * On later deploys Alchemy compares the bundle's content hash with the
 * deployed one: unchanged code, env and bindings are a no-op with no SSH
 * at all; changed code or env re-copies and restarts the unit, a few
 * seconds end to end. A new `server` replaces the Service (deployed on the
 * new server, then removed from the old). Deleting stops and disables the
 * unit and removes its files.
 *
 * ### Graceful stop
 * `systemctl stop` and every redeploy's `restart` send SIGTERM. The process
 * then stops accepting connections, lets in-flight requests finish, stops
 * `ServerHost.run` loops and closes its scopes, so finalizers run (a
 * `Telemetry.ShipLogs` / OTLP exporter flushes its buffer) before it exits.
 * The budget is 30 seconds (`ALCHEMY_SHUTDOWN_TIMEOUT_MS`, alchemy's managed
 * shutdown): connections still open at 80% of it are closed, and at 90% the
 * process exits anyway, before systemd's `TimeoutStopSec` would kill it.
 * An async Service's `fetch` handler gets the same drain.
 *
 * ### Trust: host keys
 * Every SSH connection a deploy makes requires the server's host key
 * (`StrictHostKeyChecking=yes` against a per-session `known_hosts`): the key
 * Alchemy generated and installed through the server's bootstrap
 * (`hostKeyTrust: "pinned"`), or the one recorded at the server's first login
 * (`"first-use"`, a server with your own `userData`). A server that presents
 * another key gets nothing — no bundle, no env file — and the deploy fails
 * with `SshError` `reason: "host-key-mismatch"`. A server with no recorded
 * key (created before host keys were pinned, `bootstrap: false`) is
 * trusted on first use for that deploy, with a warning.
 *
 * ### Verified live
 * On one `AM1` (2026-12-01): an HTTP Service with `/health` and a
 * background worker deployed, updated with new code and env, and removed
 * cleanly (units, files and the mount gone); `Cloud.MountVolume` at a custom
 * path with our fstab line once; the unit's 30 s stop timeout; a
 * `Website.StaticSite` on the same server. NOT live-verified: the container
 * form, the async form, host-key pinning (added after that run), a step
 * timeout, `build.install`.
 *
 * ### The /health rule
 * A Service with a `port` **must serve `/health`**: the deploy polls it and
 * fails, with the unit's journal, when it never answers. Keep it trivial.
 *
 * ### Reachability
 * `url` is the server's public IP and the Service's port: no proxy in
 * between. A Better Stack Cloud server with a `Cloud.Firewall` attached
 * admits only what its rules allow, so open the port (and keep `tcp/22`
 * open to the deploying machine, which the deploy needs):
 *
 * **Example:** Open the Service's port
 * ```typescript
 * const firewall = yield* BetterStack.Cloud.Firewall("Fw", {});
 * yield* BetterStack.Cloud.FirewallRule("Ssh", {
 *   firewallId: firewall.id,
 *   direction: "inbound",
 *   protocol: "tcp",
 *   portFrom: 22,
 *   ipAddresses: ["0.0.0.0/0", "::/0"],
 * });
 * yield* BetterStack.Cloud.FirewallRule("Api", {
 *   firewallId: firewall.id,
 *   direction: "inbound",
 *   protocol: "tcp",
 *   portFrom: 3000,
 *   ipAddresses: ["0.0.0.0/0", "::/0"],
 * });
 * ```
 *
 * For a stable front door with health checks and TLS, put a
 * `Cloud.LoadBalancer` in front and allow the port from the private
 * network only.
 *
 * ### Environment and Config
 * Pass values with `env` and read them through Effect's `Config` (the
 * runtime's `ConfigProvider` reads the process environment). Alchemy also
 * sets `PORT` (with `port`), `HOST`, `ALCHEMY_STACK_NAME`, `ALCHEMY_STAGE`
 * and `ALCHEMY_PHASE=runtime`. A `Config` read in the implementation at
 * deploy time is captured into the env as well. `Redacted` values (an
 * Errors DSN, a source token, a value a binding sets through
 * `RuntimeContext`) land in clear text only in the env file on the server
 * (`/opt/<unitName>/env`, mode 600), never in SSH command lines, the
 * Service's attributes or the plan output (shown `(redacted)`). The state
 * file keeps them inside the state store's `__redacted__` marker — in clear
 * text there with the default local state, as it keeps every secret
 * (the server's deploy key included): protect `.alchemy/state`.
 *
 * **Example:** `env` + `Config`
 * ```typescript
 * export default class Api extends BetterStack.Cloud.Service<Api>()(
 *   "Api",
 *   { server: Box, main: import.meta.url, port: 3000, env: { GREETING: "hello" } },
 *   Effect.gen(function* () {
 *     return {
 *       fetch: Effect.gen(function* () {
 *         const greeting = yield* Config.String("GREETING");
 *         return HttpServerResponse.text(greeting);
 *       }).pipe(Effect.orDie),
 *     };
 *   }),
 * ) {}
 * ```
 *
 * ### Background services
 * Leave out `port` and `fetch` and register a long-running loop with
 * `ServerHost.run`: a worker, a queue consumer, a scheduler. systemd
 * supervises it: when the loop exits or crashes, the unit restarts after
 * 5 seconds.
 *
 * **Example:** A worker
 * ```typescript
 * export default class Worker extends BetterStack.Cloud.Service<Worker>()(
 *   "Worker",
 *   { server: Box, main: import.meta.url },
 *   Effect.gen(function* () {
 *     const host = yield* ServerHost;
 *     yield* host.run(
 *       Effect.gen(function* () {
 *         yield* Effect.log("tick");
 *       }).pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.asVoid),
 *     );
 *   }),
 * ) {}
 * ```
 *
 * ### Several Services on one server
 * Each Service is its own unit with its own bundle, env file and
 * lifecycle. Point several at the same `server`; two Services mounting the
 * same volume at the same path share one attach and one mount.
 *
 * ### Volumes
 * Bind a `Cloud.Volume` with `Cloud.MountVolume` inside the implementation
 * and use it as a directory. The deploy attaches it to the Service's server
 * (Cloud API), mounts its device at the path and adds a `nofail`
 * `/etc/fstab` line; when no Service binds the path any more it is
 * unmounted again.
 *
 * **Example:** Mount a volume
 * ```typescript
 * export default class Api extends BetterStack.Cloud.Service<Api>()(
 *   "Api",
 *   { server: Box, main: import.meta.url, port: 3000 },
 *   Effect.gen(function* () {
 *     const mount = yield* BetterStack.Cloud.MountVolume(Data, { path: "/data" });
 *     return {
 *       fetch: Effect.gen(function* () {
 *         const fs = yield* FileSystem.FileSystem;
 *         const text = yield* fs.readFileString(`${mount.path}/hello.txt`);
 *         return HttpServerResponse.text(text);
 *       }).pipe(Effect.orDie),
 *     };
 *   }).pipe(Effect.provide(BetterStack.Cloud.MountVolumeLive)),
 * ) {}
 * ```
 *
 * ### Logs
 * A Service logs to the systemd journal. Read it over SSH:
 *
 * ```sh
 * ssh root@<sshHost> journalctl -u <unitName> -f
 * ```
 *
 * or from a stack with `Cloud.Ssh`. Ship the logs to Better Stack with a
 * `Telemetry.Source` (see "Observability"). A failed deploy already prints
 * the last 80 journal lines.
 *
 * ### Running your own image
 * **Example:** A Dockerfile build, run with Docker on the server
 * ```typescript
 * const worker = yield* BetterStack.Cloud.Service("Worker", {
 *   server,
 *   context: "./worker",
 *   env: { QUEUE: "jobs" },
 * });
 * ```
 *
 * The image is built with the local Docker CLI for `platform`, saved, copied
 * over SSH and `docker load`ed; the unit runs `docker run --network host`
 * with the env (multi-line values included) and the bound volumes as
 * `-v <path>:<path>`.
 *
 * ### Async Services
 * You don't have to use Effect. Call `Service` with `main` pointing at a
 * file and no implementation: the file is bundled with a small `node:http`
 * adapter and no Effect runtime. A `default` export with
 * `fetch(request, env)` is served on `PORT`; any other module simply runs
 * (a plain Node program). {@link InferEnv} types `env`.
 *
 * **Example:** Declare an async Service
 * ```typescript
 * export const Ping = BetterStack.Cloud.Service("Ping", {
 *   server: Box,
 *   main: "./src/ping.ts",
 *   port: 3001,
 *   env: { GREETING: "pong" },
 * });
 * export type PingEnv = BetterStack.Cloud.InferEnv<typeof Ping>;
 * ```
 *
 * **Example:** The handler
 * ```typescript
 * import type { PingEnv } from "../alchemy.run.ts";
 *
 * export default {
 *   async fetch(request: Request, env: PingEnv) {
 *     if (new URL(request.url).pathname === "/health") return new Response("ok");
 *     return new Response(env.GREETING);
 *   },
 * };
 * ```
 *
 * ### Observability
 * Better Stack is also where the Service is watched from. Instrument the
 * code with Effect's own OpenTelemetry — a named span per unit of work
 * (`Effect.fn`), attributes on the span, structured logs with annotations,
 * `Metric`s — and provide ONE `Telemetry.Export` layer: traces, logs and
 * metrics reach an OpenTelemetry source with that source's own token. Error
 * tracking (`Errors.Dsn`), a heartbeat (`Incidents.heartbeatJob`) and an
 * uptime monitor complete it (`examples/observability` is this stack,
 * runnable). Each credential arrives through a binding, as a secret in the
 * env file only.
 *
 * **Example:** Spans, logs and metrics of the Api, exported to one source
 * ```typescript
 * export const Otel = BetterStack.Telemetry.Source("Otel", { platform: "open_telemetry" });
 * export const Errors = BetterStack.Errors.Application("Errors", { platform: "node_errors" });
 *
 * const ordersPlaced = Metric.counter("orders_placed", { incremental: true });
 *
 * const placeOrder = Effect.fn("orders.place")(function* (orderId: string) {
 *   yield* Effect.annotateCurrentSpan({ "order.id": orderId });
 *   yield* Metric.update(ordersPlaced, 1);
 *   yield* Effect.logInfo("order placed").pipe(Effect.annotateLogs({ orderId }));
 * });
 *
 * export default class Api extends BetterStack.Cloud.Service<Api>()(
 *   "Api",
 *   { server: Box, main: import.meta.url, port: 3000 },
 *   Effect.gen(function* () {
 *     yield* BetterStack.Errors.Dsn(Errors); // SENTRY_DSN for a Sentry SDK
 *     return {
 *       fetch: Effect.gen(function* () {
 *         yield* placeOrder("o-1");
 *         return HttpServerResponse.text("ok");
 *       }),
 *     };
 *   }).pipe(
 *     Effect.provide(
 *       Layer.mergeAll(
 *         BetterStack.Errors.DsnLive,
 *         BetterStack.Telemetry.Export({ source: Otel, serviceName: "api" }),
 *       ),
 *     ),
 *   ),
 * ) {}
 * ```
 *
 * **Example:** A heartbeat for the worker's job, a monitor on the Api
 * ```typescript
 * export const JobDone = BetterStack.Incidents.Heartbeat("JobDone", { period: 300, grace: 120 });
 *
 * const runJob = Effect.fn("worker.export")(function* () {
 *   yield* Effect.logInfo("export finished");
 * });
 *
 * export default class Worker extends BetterStack.Cloud.Service<Worker>()(
 *   "Worker",
 *   { server: Box, main: import.meta.url },
 *   Effect.gen(function* () {
 *     const watched = yield* BetterStack.Incidents.heartbeatJob(JobDone);
 *     const inHost = yield* BetterStack.withHostRuntime;
 *     const host = yield* ServerHost;
 *     yield* host.run(
 *       inHost(watched(runJob()).pipe(Effect.ignore, Effect.repeat(Schedule.spaced("5 minutes")))),
 *     );
 *   }).pipe(
 *     Effect.provide(
 *       Layer.mergeAll(
 *         BetterStack.Incidents.SendHeartbeatHttp,
 *         BetterStack.Incidents.ReportHeartbeatHttp,
 *         BetterStack.Telemetry.Export({ source: Otel, serviceName: "worker" }),
 *       ),
 *     ),
 *   ),
 * ) {}
 *
 * // alchemy.run.ts
 * const api = yield* Api;
 * yield* BetterStack.Incidents.Monitor("ApiUp", {
 *   url: Output.interpolate`${api.url}/health`,
 *   monitorType: "status",
 * });
 * ```
 *
 * The source token, DSN and heartbeat URL are `Redacted`: they reach the
 * server only inside the env file. A failed or missing job run raises an
 * incident; a dead Api fails the monitor.
 *
 * @resource
 * @product Cloud
 */
export const Service: {
  /**
   * Async (no-implementation) form: `main` is a plain handler file or Node
   * program. Captures the `env` literal so {@link InferEnv} types the
   * handler's `env`. Declared before the platform's own signatures so it
   * wins overload resolution for a two-argument call.
   */
  <const Env extends Record<string, any>, PropsReq = never, const Id extends string = string>(
    id: Id,
    props:
      | InputProps<ServiceProps<Env>>
      | Effect.Effect<InputProps<ServiceProps<Env>>, never, PropsReq>,
  ): Effect.Effect<Service<Env>, never, Providers | PropsReq> & PlatformIdentity<Id>;
} & Platform<Service, ServiceServices, ServiceShape, ServiceRuntimeContext> = Platform(
  "BetterStack.Cloud.Service",
  {
    createRuntimeContext: createCloudHostRuntimeContext("BetterStack.Cloud.Service"),
    // `{ server: Box }` at module scope is an Effect. Yield it here so the
    // server is registered and `news.server` is its resolved attributes at
    // reconcile (the same DX as `yield* Server(...)` inside Effect.gen).
    transformProps: (_id, props) =>
      Effect.gen(function* () {
        if (globalThis.__ALCHEMY_RUNTIME__) return props;
        const server = Effect.isEffect(props.server)
          ? yield* props.server as Effect.Effect<Server, never, Providers>
          : props.server;
        return { ...props, server };
      }),
  },
);

/** The Service's props can't be deployed: no server, no address, no deploy key, or not exactly one of `main`/`context`. */
export class ServiceError extends Data.TaggedError("ServiceError")<{
  readonly message: string;
  readonly reason: "no-server" | "no-address" | "no-deploy-key" | "main-or-context";
}> {}

/** How a container Service builds its image archive (default: the local Docker CLI). */
export type ServiceImageBuild = (
  source: ImageArchiveSource,
  options: { readonly tag: string; readonly output: string },
) => Effect.Effect<
  Uint8Array<ArrayBufferLike>,
  { readonly _tag: string; readonly message?: string }
>;

/**
 * Replace how a container Service (`context`) builds its image archive
 * (default `undefined`: `docker build` + `docker save` with the local Docker
 * CLI). Read once, when the provider layer is built. Offline tests provide
 * a fake that returns bytes.
 */
export const ServiceImageBuilder = Context.Reference<ServiceImageBuild | undefined>(
  "betterstack-alchemy/Cloud/ServiceImageBuilder",
  { defaultValue: () => undefined },
);

const DEFAULT_PORT = 3000;

/** How long each remote step may take (each overridable as `WaitBudgets` `step-<name>`). */
const STEP_BUDGETS = {
  // cloud-init on a fresh server (it installs Node.js), then apt for curl/unzip.
  tools: { timeout: "20 minutes", interval: "1 second" },
  node: { timeout: "15 minutes", interval: "1 second" },
  docker: { timeout: "15 minutes", interval: "1 second" },
  mount: { timeout: "3 minutes", interval: "1 second" },
  unmount: { timeout: "2 minutes", interval: "1 second" },
  chmod: { timeout: "1 minute", interval: "1 second" },
  // unzip, `npm install` when `build.install` is set, systemctl.
  start: { timeout: "15 minutes", interval: "1 second" },
  // On top of the health budget itself.
  health: { timeout: "2 minutes", interval: "1 second" },
} satisfies Record<string, WaitBudget>;

const DEFAULTS = {
  ssh: { timeout: "5 minutes", interval: "5 seconds" },
  health: { timeout: "60 seconds", interval: "2 seconds" },
  attach: { timeout: "20 minutes", interval: "3 seconds" },
  /** An attached volume's `devicePath` / `mountPath` showing up in the API. */
  device: { timeout: "2 minutes", interval: "3 seconds" },
} satisfies Record<string, WaitBudget>;

/** The parts of a `Cloud.Server`'s attributes a Service reads. */
interface ServerLike {
  readonly id?: unknown;
  readonly serverId?: unknown;
  readonly availabilityZone?: unknown;
  readonly ipv4?: unknown;
  readonly ipv6?: unknown;
  readonly sshHost?: unknown;
  readonly sshUser?: unknown;
  readonly privateKey?: unknown;
  readonly deployKeySlug?: unknown;
  readonly hostPublicKey?: unknown;
  readonly LogicalId?: unknown;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const serverIdOf = (value: unknown): string | undefined => {
  if (value === null || typeof value !== "object") return undefined;
  const rec = value as ServerLike;
  return text(rec.serverId) ?? text(rec.id);
};

const reveal = (value: unknown): string | undefined =>
  Redacted.isRedacted(value) ? text(Redacted.value(value)) : text(value);

const createUnitName = (id: string, existing?: string) =>
  existing !== undefined
    ? Effect.succeed(existing)
    : createPhysicalName({ id, maxLength: 64, lowercase: true }).pipe(
        Effect.map((name) => name.replaceAll(/[^a-z0-9-]/g, "-")),
      );

const serviceUrl = (ipv4: string | undefined, ipv6: string | undefined, port: number) =>
  ipv4 !== undefined
    ? `http://${ipv4}:${port}`
    : ipv6 !== undefined
      ? `http://[${ipv6}]:${port}`
      : undefined;

/** What decides a redeploy, minus server attributes that don't matter to the unit. */
const relevant = (props: ServiceProps) => {
  const server = props.server as unknown as ServerLike;
  return {
    ...props,
    server: {
      serverId: serverIdOf(server),
      sshHost: text(server?.sshHost) ?? text(server?.ipv4) ?? text(server?.ipv6),
      ipv4: text(server?.ipv4),
      ipv6: text(server?.ipv6),
      deployKeySlug: text(server?.deployKeySlug),
    },
  };
};

const toSeconds = (input: Duration.Input) =>
  Math.max(1, Math.round(Duration.toMillis(Duration.fromInputUnsafe(input)) / 1000));

export const ServiceProvider = () =>
  Provider.effect(
    Service,
    Effect.gen(function* () {
      const stack = yield* Stack;
      const budget = yield* budgetsFor(TYPE);
      const virtualEntryPlugin = yield* Bundle.virtualEntryPlugin;
      const hosted = createCloudHostedSupport({
        stackName: stack.name,
        stage: stack.stage,
        virtualEntryPlugin,
      });
      const platform = yield* Effect.context<SshServices>();
      const connectOverride = yield* SshConnector;
      const connect: SshConnect =
        connectOverride ??
        ((target) => openSshClient(target).pipe(Effect.provideContext(platform)));
      const imageOverride = yield* ServiceImageBuilder;
      const buildImage: ServiceImageBuild =
        imageOverride ??
        ((source, options) =>
          buildImageArchive(source, options).pipe(
            Effect.provide(DockerLive),
            Effect.provideContext(platform),
          ));

      const sourceOf = (props: ServiceProps): ImageArchiveSource => ({
        context: props.context!,
        dockerfile: props.dockerfile,
        platform: props.platform ?? "linux/amd64",
      });

      /** The SSH target of the Service's server: its address and deploy key. */
      const targetOf = (props: ServiceProps, id: string) =>
        Effect.gen(function* () {
          const server = props.server as unknown as ServerLike;
          const host = sshHostOf(server);
          if (host === undefined) {
            return yield* new ServiceError({
              reason: "no-address",
              message: `${TYPE} '${id}': the server has no public address to SSH to`,
            });
          }
          const privateKey = reveal(server.privateKey);
          if (privateKey === undefined) {
            return yield* new ServiceError({
              reason: "no-deploy-key",
              message: `${TYPE} '${id}': the server has no Alchemy deploy key (it was created with bootstrap: false, or looked up), so the Service can't SSH in`,
            });
          }
          if (text(server.hostPublicKey) === undefined) {
            yield* Effect.logWarning(
              `${TYPE} '${id}': the server has no recorded host key (created before host keys were pinned, or with bootstrap: false): this deploy trusts the key it is shown on first use`,
            );
          }
          return {
            host,
            privateKey: Redacted.make(privateKey),
            user: text(server.sshUser) ?? "root",
            // Required on every connection; none known: the session trusts first use (warned).
            hostKey: text(server.hostPublicKey),
          };
        });

      /** Run `body` in one SSH session, closed afterwards. */
      const withSession = <A, E, R>(
        target: {
          host: string;
          privateKey: Redacted.Redacted<string>;
          user: string;
          hostKey: string | undefined;
        },
        body: (ssh: SshSession) => Effect.Effect<A, E, R>,
      ) =>
        Effect.acquireUseRelease(
          connect(target),
          (ssh) => body(ssh).pipe(Effect.provideContext(platform)),
          (ssh) => ssh.close.pipe(Effect.provideContext(platform)),
        );

      // Two Services binding the same volume in one deploy run concurrently:
      // attach and mount it one at a time, so the second finds it attached
      // and mounted instead of racing the first (one attach, one mount).
      const volumeLocks = new Map<string, Semaphore.Semaphore>();
      const volumeLock = (volumeId: string) => {
        let lock = volumeLocks.get(volumeId);
        if (lock === undefined) {
          lock = Semaphore.makeUnsafe(1);
          volumeLocks.set(volumeId, lock);
        }
        return lock;
      };

      const codeHash = (props: ServiceProps) =>
        props.context !== undefined
          ? hashImageArchive(sourceOf(props)).pipe(Effect.provideContext(platform))
          : hosted
              .bundleProgram({ ...props, main: props.main ?? "" })
              .pipe(Effect.map(({ hash }) => hash));

      return Service.Provider.of({
        // Not `serverId`/`availabilityZone`: a Service moved to another server is a new one.
        stables: ["unitName"],
        // systemd units have no Cloud API to list them. Nuke deletes the
        // server they live on; an empty list is the documented shape for
        // parent-keyed resources.
        nuke: { dependsOn: ["BetterStack.Cloud.Server"] },
        list: () => Effect.succeed([]),

        diff: Effect.fn(function* ({ news, olds, output, oldBindings, newBindings }) {
          if (!isResolved(news)) {
            // A server created or replaced in this deploy has no id yet: the Service moves to a
            // new server, so it is a replacement (the engine would plan an update, and the old
            // unit would keep running on the old server; finding Y2).
            // Only the server's identity counts: a server that is merely updated in this deploy
            // has its id resolved (a stable) while its other attributes are not.
            const server = (news as { server?: { serverId?: unknown; id?: unknown } }).server;
            const identity = server?.serverId ?? server?.id;
            if (
              output !== undefined &&
              (identity === undefined || !isResolved(identity as never))
            ) {
              return { action: "replace" } as const;
            }
            return undefined;
          }
          const next = news as ServiceProps;
          const nextServer = serverIdOf(next.server);
          if (output !== undefined && nextServer !== undefined && output.serverId !== nextServer) {
            return { action: "replace" } as const;
          }
          if (output === undefined) return undefined;
          if ((next.main === undefined) === (next.context === undefined)) return undefined;
          if ((yield* codeHash(next)) !== output.code.hash) return { action: "update" } as const;
          if (havePropsChanged(relevant(olds as ServiceProps), relevant(next))) {
            return { action: "update" } as const;
          }
          if (!isResolved(newBindings)) return undefined;
          const bindingsChanged = diffBindings(
            oldBindings as ResourceBinding[],
            newBindings as ResourceBinding[],
          ).some((binding) => binding.action !== "noop");
          return bindingsChanged ? ({ action: "update" } as const) : ({ action: "noop" } as const);
        }),

        read: Effect.fn(function* ({ output }) {
          if (output === undefined) return undefined;
          const live = yield* Cloud.getServer({
            id: output.serverId,
            availabilityZone: output.availabilityZone,
          }).pipe(Effect.catchTag("NotFound", () => Effect.succeed(undefined)));
          if (live === undefined || live.status === "destroyed" || live.status === "terminated") {
            return undefined;
          }
          const addresses = live.ipAddresses ?? [];
          const ipv4 = addresses.find((a) => a.type === "ipv4" && a.ip)?.ip;
          const ipv6 = addresses.find((a) => a.type === "ipv6" && a.ip)?.ip;
          return { ...output, ipv4, ipv6, url: serviceUrl(ipv4, ipv6, output.port) };
        }),

        reconcile: Effect.fn(function* ({ id, news, output, bindings }) {
          const props = news as ServiceProps;
          const server = props.server as unknown as ServerLike;
          const serverId = serverIdOf(server);
          if (serverId === undefined) {
            return yield* new ServiceError({
              reason: "no-server",
              message: `${TYPE} '${id}' requires a resolved Cloud.Server`,
            });
          }
          if ((props.main === undefined) === (props.context === undefined)) {
            return yield* new ServiceError({
              reason: "main-or-context",
              message: `${TYPE} '${id}' takes exactly one of 'main' and 'context'`,
            });
          }
          const target = yield* targetOf(props, id);
          const availabilityZone = text(server.availabilityZone);
          const ipv4 = text(server.ipv4);
          const ipv6 = text(server.ipv6);
          const port = props.port ?? DEFAULT_PORT;
          const unitName = yield* createUnitName(id, output?.unitName);
          const appDir = appDirOf(unitName);
          const { env: bindingEnv, volumes } = collectBindingState(
            bindings as ResourceBinding<ServiceBinding>[],
          );
          const env = composeEnv({
            bindingEnv,
            alchemyEnv: hosted.alchemyEnv,
            port: props.port,
            env: props.env,
          });
          // Mount paths reach a unit file, fstab and shell scripts: plain absolute paths only (Y10).
          for (const volume of [...volumes, ...(output?.volumes ?? [])]) {
            if (!isValidMountPath(volume.path)) {
              return yield* new MountPathInvalid({
                path: volume.path,
                message: `${TYPE} '${id}': mount path ${JSON.stringify(volume.path)} is not a plain absolute path (letters, digits, '.', '_', '-' and '/' only, no '..')`,
              });
            }
          }
          const mountPaths = [...new Set(volumes.map((volume) => volume.path))];
          // Mounts this Service had and no longer binds (by path).
          const dropped = (output?.volumes ?? []).filter(
            (old) => !volumes.some((volume) => volume.path === old.path),
          );

          // Build locally first: nothing on the server changes when it fails.
          const image =
            props.context !== undefined
              ? yield* Effect.gen(function* () {
                  const fs = yield* FileSystem.FileSystem;
                  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alchemy-betterstack-" });
                  const source = sourceOf(props);
                  return {
                    archive: yield* buildImage(source, {
                      tag: `alchemy-${unitName}:latest`,
                      output: `${dir}/image.tar`,
                    }),
                    hash: yield* hashImageArchive(source),
                  };
                }).pipe(Effect.scoped, Effect.provideContext(platform))
              : undefined;
          const program =
            image === undefined
              ? yield* hosted.bundleProgram({ ...props, main: props.main ?? "" })
              : undefined;
          const hash = image?.hash ?? program!.hash;
          const envFile =
            image !== undefined ? yield* containerEnvFile(env) : yield* systemdEnvFile(env);
          const unit =
            image !== undefined
              ? renderImageUnit({ unitName, mounts: mountPaths })
              : renderUnit({ unitName, entryRel: program!.entryRel, mounts: mountPaths });
          const health = budget("health", DEFAULTS.health);
          const intervalSeconds = toSeconds(health.interval);
          const attempts = Math.max(1, Math.ceil(toSeconds(health.timeout) / intervalSeconds));

          yield* withSession(target, (ssh) =>
            Effect.gen(function* () {
              /** One remote step, bounded by its budget (finding Y12). */
              const run = (
                step: keyof typeof STEP_BUDGETS,
                command: string,
                volume?: BoundVolume,
              ) => {
                const limit = Duration.fromInputUnsafe(
                  budget(`step-${step}`, {
                    timeout:
                      step === "health"
                        ? Duration.sum(
                            Duration.fromInputUnsafe(health.timeout),
                            Duration.fromInputUnsafe(STEP_BUDGETS.health.timeout),
                          )
                        : STEP_BUDGETS[step].timeout,
                    interval: "1 second",
                  }).timeout,
                );
                return ssh.exec(command).pipe(
                  Effect.catch(classifyExit({ unitName, host: target.host, volume })),
                  Effect.timeoutOrElse({
                    duration: limit,
                    orElse: () =>
                      Effect.fail(
                        new ServiceStepTimeout({
                          step,
                          unitName,
                          host: target.host,
                          message: `${TYPE} '${id}': the remote step '${step}' on ${target.host} did not finish within ${Duration.format(limit)}; the SSH command was stopped`,
                        }),
                      ),
                  }),
                );
              };
              yield* waitForSsh(ssh, budget("ssh", DEFAULTS.ssh));
              yield* run("tools", toolsScript(appDir));
              yield* run(
                image !== undefined ? "docker" : "node",
                image !== undefined ? dockerScript : nodeScript,
              );
              for (const volume of volumes) {
                yield* Effect.gen(function* () {
                  const { device, fallbackMount, fsType } = yield* ensureAttached({
                    volume,
                    serverId,
                    availabilityZone,
                    attach: budget("attach", DEFAULTS.attach),
                    device: budget("device", DEFAULTS.device),
                  });
                  yield* run(
                    "mount",
                    mountScript({ unitName, device, fallbackMount, path: volume.path, fsType }),
                    volume,
                  );
                }).pipe(volumeLock(volume.volumeId).withPermits(1));
              }
              for (const volume of dropped) {
                yield* run("unmount", unmountScript({ unitName, path: volume.path }));
              }
              if (image !== undefined) {
                yield* ssh.scp(image.archive, `${appDir}/image.tar`);
              } else {
                yield* ssh.scp(program!.archive, `${appDir}/bundle.zip`);
              }
              // Created 0600 (staged with that mode, `scp -p`): never readable by others (Y11).
              yield* ssh.scp(new TextEncoder().encode(envFile), `${appDir}/env`, { mode: 0o600 });
              yield* run("chmod", `chmod 600 ${shellQuote(`${appDir}/env`)}`);
              yield* ssh.scp(
                new TextEncoder().encode(unit),
                `/etc/systemd/system/${unitName}.service`,
              );
              yield* Effect.gen(function* () {
                yield* run(
                  "start",
                  image !== undefined ? startImageScript(unitName) : startScript(unitName),
                );
                yield* run(
                  "health",
                  healthScript({
                    unitName,
                    // A container's health is only "active" (as on Hetzner).
                    port: image === undefined ? props.port : undefined,
                    attempts,
                    intervalSeconds,
                  }),
                );
              }).pipe(
                // A FIRST deploy that fails once the unit is installed (not healthy, a step
                // timeout) takes the unit off the server again: the engine keeps no attributes
                // for a failed create, so a later removal could not find it, and it would
                // crash-loop under `Restart=always` for good (seen live on 2026-12-01). The
                // error already carries the journal. A failed UPDATE keeps the unit: state
                // still has it, and the next deploy or removal handles it.
                Effect.tapError(() =>
                  output !== undefined
                    ? Effect.void
                    : Effect.gen(function* () {
                        yield* ssh.exec(removeScript(unitName));
                        for (const volume of volumes) {
                          yield* ssh.exec(unmountScript({ unitName, path: volume.path }));
                        }
                      }).pipe(
                        Effect.catch((cleanup) =>
                          Effect.logWarning(
                            `${TYPE} '${id}': removing unit ${unitName} after its failed first deploy failed too: ${String(cleanup)}`,
                          ),
                        ),
                      ),
                ),
              );
            }),
          );

          return {
            serverId,
            availabilityZone,
            ipv4,
            ipv6,
            port,
            url: serviceUrl(ipv4, ipv6, port),
            unitName,
            code: { hash },
            volumes: volumes.map((volume) => ({ volumeId: volume.volumeId, path: volume.path })),
          } satisfies ServiceAttributes;
        }),

        delete: Effect.fn(function* ({ id, olds, output }) {
          const target = yield* targetOf(olds as ServiceProps, id).pipe(
            Effect.catchTag("ServiceError", (error) =>
              Effect.logWarning(`${error.message}; unit ${output.unitName} left in place`).pipe(
                Effect.as(undefined),
              ),
            ),
          );
          if (target === undefined) return;
          yield* withSession(target, (ssh) =>
            Effect.gen(function* () {
              // Stop the unit first: a running process keeps its mount busy.
              yield* ssh.exec(removeScript(output.unitName));
              for (const volume of output.volumes ?? []) {
                yield* ssh.exec(unmountScript({ unitName: output.unitName, path: volume.path }));
              }
            }),
          ).pipe(
            // The server is gone (deleted out of band, or unreachable): nothing to stop.
            Effect.catchTag("SshError", (error) =>
              Effect.logWarning(
                `${TYPE} '${id}': could not reach the server to remove unit ${output.unitName}: ${error.message}`,
              ),
            ),
          );
        }),
      });
    }),
  );
