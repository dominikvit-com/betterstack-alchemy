/**
 * Module-scope declarations the Incidents binding fixtures share: the
 * server, a heartbeat (paused, no alert channel), an unpublished status page
 * nobody can subscribe to, and the explicit API tokens the management
 * bindings take (read from these variables of the deploying process, which
 * the test sets; never from the deployer's own credentials).
 */
import * as BetterStack from "../../../src/index.ts";

const team = process.env.BETTERSTACK_TEST_MODE === "live" ? {} : { teamId: "t1" };

export const IncidentsBox = BetterStack.Cloud.Server("IncidentsBox", {
  serverType: "AM1",
  image: "ubuntu-26-04",
  ...team,
});

/** The job's heartbeat. Quiet: paused, every alert channel off. */
export const JobDone = BetterStack.Incidents.Heartbeat("JobDone", {
  period: 60,
  grace: 60,
  paused: true,
  call: false,
  sms: false,
  email: false,
  push: false,
  criticalAlert: false,
});

/** A status page nobody sees: unpublished, not subscribable. */
export const PublicStatus = BetterStack.Incidents.StatusPage("PublicStatus", {
  companyName: "Bindings test",
  subdomain: "alchemy-bindings-status",
  timezone: "UTC",
  published: false,
  subscribable: false,
});

/** The token the incident bindings bind (an Uptime API token in real use). */
export const IncidentsToken = BetterStack.apiTokenFromConfig("BINDINGS_TEST_INCIDENTS_TOKEN");

/** The token the status-page bindings bind. */
export const StatusToken = BetterStack.apiTokenFromConfig("BINDINGS_TEST_STATUS_TOKEN");
