// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region create
    const backup = yield* BetterStack.Incidents.Heartbeat("backup", {
      name: "Nightly database backup",
      period: 86400,
      grace: 7200,
      email: true,
      push: true,
    });
    // #endregion create

    // #region group
    const jobs = yield* BetterStack.Incidents.HeartbeatGroup("jobs", { name: "Nightly jobs" });
    yield* BetterStack.Incidents.Heartbeat("export", {
      name: "Nightly export",
      period: 86400,
      grace: 3600,
      heartbeatGroupId: jobs.id,
      maintenanceDays: ["sat", "sun"],
      maintenanceFrom: "00:00:00",
      maintenanceTo: "06:00:00",
      maintenanceTimezone: "London",
    });
    // #endregion group

    // #region output
    return { backupUrl: backup.url };
    // #endregion output
  }),
);
