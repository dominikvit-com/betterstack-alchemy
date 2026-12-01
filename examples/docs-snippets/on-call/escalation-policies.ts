// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region steps
    const schedule = yield* BetterStack.Incidents.OnCallSchedule("primary", {
      name: "Primary on-call",
    });
    const high = yield* BetterStack.Incidents.Severity("high", {
      name: "High",
      call: true,
      push: true,
    });
    const onCall = yield* BetterStack.Incidents.EscalationPolicy("on-call", {
      name: "On-call, then the whole team",
      repeatCount: 3,
      repeatDelay: 300,
      steps: [
        {
          type: "escalation",
          waitBefore: 0,
          severityId: high.id,
          stepMembers: [{ type: "current_on_call", id: schedule.id }],
        },
        {
          type: "escalation",
          waitBefore: 600,
          severityId: high.id,
          stepMembers: [{ type: "entire_team" }],
        },
      ],
    });
    // #endregion steps

    // #region group
    const payments = yield* BetterStack.Incidents.EscalationPolicyGroup("payments", {
      name: "Payments",
    });
    yield* BetterStack.Incidents.EscalationPolicy("payments-on-call", {
      name: "Payments on-call",
      escalationPolicyGroupId: payments.id,
      steps: [{ type: "escalation", waitBefore: 0, stepMembers: [{ type: "current_on_call" }] }],
    });
    // #endregion group

    // #region use
    yield* BetterStack.Incidents.Monitor("checkout", {
      url: "https://checkout.example.com/health",
      monitorType: "status",
      escalationPolicyId: onCall.id,
    });
    // #endregion use

    return { policyId: onCall.id };
  }),
);
