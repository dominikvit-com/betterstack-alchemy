// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const policy = yield* BetterStack.Incidents.EscalationPolicy("on-call", {
      name: "On-call",
      steps: [{ type: "escalation", waitBefore: 0, stepMembers: [{ type: "current_on_call" }] }],
    });

    // #region incoming
    const grafana = yield* BetterStack.Incidents.GrafanaIntegration("grafana", {
      name: "Grafana alerts",
      escalationPolicyId: policy.id,
    });
    // #endregion incoming

    // #region warnings
    yield* BetterStack.Incidents.DatadogIntegration("datadog", {
      name: "Datadog alerts",
      escalationPolicyId: policy.id,
      alertingRule: "alert_and_warn",
    });
    // #endregion warnings

    // #region pagerduty
    yield* BetterStack.Incidents.OutgoingPagerDutyIntegration("pagerduty", {
      name: "PagerDuty (payments)",
      key: yield* Config.Redacted("PAGERDUTY_ROUTING_KEY"),
      severity: "critical",
      notifyAlongsidePrimaryResponder: true,
    });
    // #endregion pagerduty

    // #region webhook
    yield* BetterStack.Incidents.OutgoingWebhookIntegration("ops-hook", {
      name: "Incidents to ops tooling",
      url: "https://ops.example.com/hooks/better-stack",
      triggerType: "incident_change",
      onIncidentStarted: true,
      onIncidentResolved: true,
      onIncidentAcknowledged: false,
      onIncidentReopened: false,
      onIncidentComment: false,
    });
    // #endregion webhook

    // #region jira
    yield* BetterStack.Incidents.JiraIntegration("jira", {
      integrationId: "12345",
      automaticIssueCreation: true,
      jiraProjectKey: "OPS",
      jiraIssueTypeId: "10004",
    });
    // #endregion jira

    // #region output
    return { grafanaWebhookUrl: grafana.webhookUrl };
    // #endregion output
  }),
);
