// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region status
    const api = yield* BetterStack.Incidents.Monitor("api", {
      url: "https://api.example.com/health",
      monitorType: "status",
      checkFrequency: 60,
    });
    // #endregion status

    // #region keyword
    yield* BetterStack.Incidents.Monitor("admin", {
      url: "https://admin.example.com",
      monitorType: "keyword",
      requiredKeyword: "Dashboard",
      authUsername: "monitor",
      authPassword: yield* Config.Redacted("ADMIN_PASSWORD"),
      regions: ["us", "eu"],
    });
    // #endregion keyword

    // #region group
    const group = yield* BetterStack.Incidents.MonitorGroup("public", {
      name: "Public endpoints",
      sortIndex: 1,
    });
    yield* BetterStack.Incidents.Monitor("site", {
      url: "https://example.com",
      monitorType: "status",
      monitorGroupId: group.id,
    });
    // #endregion group

    // #region pause
    yield* BetterStack.Incidents.MonitorGroup("maintenance", {
      name: "Under maintenance",
      paused: true,
    });
    // #endregion pause

    // #region lookup
    const existing = BetterStack.Incidents.Monitor.lookup({ id: "123456" });
    // #endregion lookup

    return { apiMonitorId: api.id, existingUrl: existing.url };
  }),
);
