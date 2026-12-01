import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { ReportHeartbeatError } from "../sdk/services/heartbeat.ts";
import type { Heartbeat } from "./Heartbeat.ts";
import { SendHeartbeat } from "./SendHeartbeat.ts";

export type { ReportHeartbeatError } from "../sdk/services/heartbeat.ts";

/**
 * Report the job's exit code and output: `POST <heartbeat url>/<exitCode>`
 * with `output` as the body. `0` reports success, anything else a failure.
 */
export type ReportHeartbeatClient = (
  exitCode: number,
  output?: string,
) => Effect.Effect<void, ReportHeartbeatError, RuntimeContext>;

/**
 * Report a job's result on an {@link Heartbeat} with its exit code and
 * output (`<url>/<exit code>`), like `curl -d "$output" "$URL/$?"` at the end
 * of a cron script. Exit code `0` counts as a ping; any other exit code opens
 * an incident at once, with the output attached to it.
 *
 * **Notifies.** A non-zero exit code opens an incident and notifies whoever
 * the heartbeat's alert settings and escalation policy name.
 *
 * **Credential.** The host receives only the heartbeat's secret `url`
 * (`Redacted`, `BETTERSTACK_HEARTBEAT_<HEARTBEAT>_URL`): no API token, and
 * it can only report on that one heartbeat.
 *
 * Provide {@link ReportHeartbeatHttp} on the host's implementation. The
 * {@link heartbeatJob} helper wraps a whole job with it.
 *
 * @see https://betterstack.com/docs/uptime/cron-and-heartbeat-monitor/
 *
 * ### Reporting a job's exit code
 * **Example:** Report the result of a nightly job
 * ```typescript
 * export default class Nightly extends BetterStack.Cloud.Service<Nightly>()(
 *   "Nightly",
 *   { server: Box, main: import.meta.url },
 *   Effect.gen(function* () {
 *     const report = yield* BetterStack.Incidents.ReportHeartbeat(NightlyDone);
 *     const inHost = yield* BetterStack.withHostRuntime;
 *     const host = yield* ServerHost;
 *     yield* host.run(inHost(report(0, "42 rows exported").pipe(Effect.ignore)));
 *   }).pipe(Effect.provide(BetterStack.Incidents.ReportHeartbeatHttp)),
 * ) {}
 * ```
 *
 * Works the same on any Alchemy host (Worker, Lambda, container).
 *
 * @binding
 * @product Incidents
 */
export interface ReportHeartbeat extends Binding.Service<
  ReportHeartbeat,
  "BetterStack.Incidents.ReportHeartbeat",
  (heartbeat: Heartbeat) => Effect.Effect<ReportHeartbeatClient>
> {}

export const ReportHeartbeat = Binding.Service<ReportHeartbeat>(
  "BetterStack.Incidents.ReportHeartbeat",
);

/** The most output sent with a failure report (the API takes up to 10 KiB). */
const MAX_OUTPUT = 10_000;

/** Options of {@link heartbeatJob}. */
export interface HeartbeatJobOptions {
  /**
   * How long one ping may take before it is abandoned (and logged).
   * @default "10 seconds"
   */
  readonly timeout?: `${number} seconds` | `${number} millis`;
}

/**
 * The cron-job pattern from Better Stack's heartbeat docs, as an Effect
 * combinator: run the job, then ping the heartbeat on success, or report a
 * failure (exit code `1`, the failure's pretty-printed cause as the output)
 * and fail as the job did. An interrupted job reports nothing. A ping that
 * fails or times out is logged and never changes the job's result.
 *
 * Needs {@link SendHeartbeat} and {@link ReportHeartbeat}: provide
 * `SendHeartbeatHttp` and `ReportHeartbeatHttp`. The host receives only the
 * heartbeat's URL.
 *
 * **Notifies.** A failed job opens an incident right away.
 *
 * ### Watching a scheduled job
 * **Example:** A backup loop that reports every run
 * ```typescript
 * export default class Backup extends BetterStack.Cloud.Service<Backup>()(
 *   "Backup",
 *   { server: Box, main: import.meta.url },
 *   Effect.gen(function* () {
 *     const watched = yield* BetterStack.Incidents.heartbeatJob(BackupDone);
 *     const inHost = yield* BetterStack.withHostRuntime;
 *     const host = yield* ServerHost;
 *     yield* host.run(
 *       inHost(
 *         watched(runBackup).pipe(
 *           Effect.ignore,
 *           Effect.repeat(Schedule.spaced("1 hour")),
 *           Effect.asVoid,
 *         ),
 *       ),
 *     );
 *   }).pipe(
 *     Effect.provide(
 *       Layer.mergeAll(
 *         BetterStack.Incidents.SendHeartbeatHttp,
 *         BetterStack.Incidents.ReportHeartbeatHttp,
 *       ),
 *     ),
 *   ),
 * ) {}
 * ```
 */
export const heartbeatJob = <Req = never>(
  heartbeat: Heartbeat | Effect.Effect<Heartbeat, never, Req>,
  options: HeartbeatJobOptions = {},
) =>
  Effect.gen(function* () {
    const send = yield* SendHeartbeat(heartbeat);
    const report = yield* ReportHeartbeat(heartbeat);
    const timeout = options.timeout ?? "10 seconds";
    const quietly = (ping: Effect.Effect<void, unknown, RuntimeContext>, what: string) =>
      ping.pipe(
        Effect.timeout(timeout),
        Effect.catchCause((cause) =>
          Effect.logWarning(`heartbeat ${what} failed`, Cause.pretty(cause)),
        ),
      );
    return <A, E, R>(job: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | RuntimeContext> =>
      job.pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? quietly(send(), "ping")
            : Cause.hasInterruptsOnly(exit.cause)
              ? Effect.void
              : quietly(report(1, Cause.pretty(exit.cause).slice(0, MAX_OUTPUT)), "failure report"),
        ),
      );
  });
