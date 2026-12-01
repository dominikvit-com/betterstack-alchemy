import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Effect from "effect/Effect";
import type { FailHeartbeatError } from "../sdk/services/heartbeat.ts";
import type { Heartbeat } from "./Heartbeat.ts";

export type { FailHeartbeatError } from "../sdk/services/heartbeat.ts";

/** Report that the job failed: one request to `<heartbeat url>/fail`. */
export type FailHeartbeatClient = () => Effect.Effect<void, FailHeartbeatError, RuntimeContext>;

/**
 * Report an explicit failure on an {@link Heartbeat} (`<url>/fail`), so an
 * incident opens right away instead of after the missed period plus grace.
 *
 * **Notifies.** Opening the incident notifies whoever the heartbeat's alert
 * settings (`call`, `sms`, `email`, `push`, `criticalAlert`) and escalation
 * policy name — use it for failures a person should hear about.
 *
 * **Credential.** The host receives only the heartbeat's secret `url`
 * (`Redacted`, `BETTERSTACK_HEARTBEAT_<HEARTBEAT>_URL`): no API token, and
 * it can only report on that one heartbeat.
 *
 * Provide {@link FailHeartbeatHttp} on the host's implementation; to also
 * send the exit code and output, use {@link ReportHeartbeat}.
 *
 * @see https://betterstack.com/docs/uptime/cron-and-heartbeat-monitor/
 *
 * ### Failing a job explicitly
 * **Example:** Fail the heartbeat when the backup finds no data
 * ```typescript
 * export default class Backup extends BetterStack.Cloud.Service<Backup>()(
 *   "Backup",
 *   { server: Box, main: import.meta.url },
 *   Effect.gen(function* () {
 *     const fail = yield* BetterStack.Incidents.FailHeartbeat(BackupDone);
 *     const inHost = yield* BetterStack.withHostRuntime;
 *     const host = yield* ServerHost;
 *     yield* host.run(inHost(fail().pipe(Effect.ignore)));
 *   }).pipe(Effect.provide(BetterStack.Incidents.FailHeartbeatHttp)),
 * ) {}
 * ```
 *
 * Works the same on any Alchemy host (Worker, Lambda, container).
 *
 * @binding
 * @product Incidents
 */
export interface FailHeartbeat extends Binding.Service<
  FailHeartbeat,
  "BetterStack.Incidents.FailHeartbeat",
  (heartbeat: Heartbeat) => Effect.Effect<FailHeartbeatClient>
> {}

export const FailHeartbeat = Binding.Service<FailHeartbeat>("BetterStack.Incidents.FailHeartbeat");
