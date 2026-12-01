// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region severity
    const low = yield* BetterStack.Incidents.Severity("low", {
      name: "Low",
      email: true,
      push: false,
      sms: false,
      call: false,
    });
    // #endregion severity

    // #region group
    const paging = yield* BetterStack.Incidents.SeverityGroup("paging", {
      name: "Paging",
      sortIndex: 1,
    });
    const critical = yield* BetterStack.Incidents.Severity("critical", {
      name: "Critical",
      call: true,
      push: true,
      criticalAlert: true,
      severityGroupId: paging.id,
    });
    // #endregion group

    // #region policy
    yield* BetterStack.Incidents.EscalationPolicy("on-call", {
      name: "On-call",
      steps: [
        {
          type: "escalation",
          waitBefore: 0,
          severityId: critical.id,
          stepMembers: [{ type: "current_on_call" }],
        },
      ],
    });
    // #endregion policy

    // #region metadata
    const site = yield* BetterStack.Incidents.Monitor("site", {
      url: "https://example.com",
      monitorType: "status",
    });
    yield* BetterStack.Incidents.Metadata("site-owner", {
      ownerType: "Monitor",
      ownerId: site.id,
      key: "Owner",
      values: [{ type: "String", value: "Platform team" }],
    });
    // #endregion metadata

    // #region catalog
    const services = yield* BetterStack.Incidents.CatalogRelation("services", {
      name: "Services",
      description: "Who owns each service",
      attributes: [{ name: "Service", primary: true }, { name: "Owner" }],
    });
    yield* BetterStack.Incidents.CatalogRecord("checkout", {
      catalogRelationId: services.id,
      attributes: [
        { attribute: { name: "Service" }, values: [{ type: "String", value: "checkout-api" }] },
        { attribute: { name: "Owner" }, values: [{ type: "String", value: "Payments team" }] },
      ],
    });
    // #endregion catalog

    return { lowSeverityId: low.id };
  }),
);
