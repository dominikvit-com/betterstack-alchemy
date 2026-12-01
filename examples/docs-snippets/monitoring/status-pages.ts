// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region page
    const page = yield* BetterStack.Incidents.StatusPage("status", {
      companyName: "Acme Cloud",
      companyUrl: "https://acme.example.com",
      subdomain: "acme-cloud-status",
      timezone: "UTC",
      subscribable: true,
    });
    // #endregion page

    // #region section
    const core = yield* BetterStack.Incidents.StatusPageSection("core", {
      statusPageId: page.id,
      name: "Core services",
      position: 0,
    });
    // #endregion section

    // #region resource
    const api = yield* BetterStack.Incidents.Monitor("api", {
      url: "https://api.acme.example.com/health",
      monitorType: "status",
    });
    yield* BetterStack.Incidents.StatusPageResource("api-item", {
      statusPageId: page.id,
      statusPageSectionId: core.id,
      resourceType: "Monitor",
      resourceId: api.id,
      publicName: "Public API",
      widgetType: "response_times",
    });
    // #endregion resource

    // #region subscriber
    yield* BetterStack.Incidents.StatusPageSubscriber("oncall", {
      statusPageId: page.id,
      email: "oncall@acme.example.com",
    });
    // #endregion subscriber

    // #region heartbeat
    const backup = yield* BetterStack.Incidents.Heartbeat("backup", {
      name: "Nightly backup",
      period: 86400,
      grace: 3600,
    });
    yield* BetterStack.Incidents.StatusPageResource("backup-item", {
      statusPageId: page.id,
      resourceType: "Heartbeat",
      resourceId: backup.id,
      publicName: "Backups",
    });
    // #endregion heartbeat

    // #region group
    const pages = yield* BetterStack.Incidents.StatusPageGroup("acme", { name: "Acme Cloud" });
    yield* BetterStack.Incidents.StatusPage("docs-status", {
      companyName: "Acme Docs",
      subdomain: "acme-docs-status",
      timezone: "UTC",
      statusPageGroupId: pages.id,
    });
    // #endregion group

    return { statusPageId: page.id };
  }),
);
