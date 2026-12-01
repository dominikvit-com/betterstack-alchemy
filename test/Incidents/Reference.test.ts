/**
 * Incidents reference data (`src/Incidents/Reference.ts`): the monitor IP
 * list, Slack integrations, integration authorizations. Live runs are
 * READ-ONLY (GETs only, in the test team).
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import { enabled, mock, mode, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });

const options = {
  tags: ["provider:betterstack:incidents", mode === "live" ? "live" : "unit"],
  timeout: 120_000,
};
const offline = test.provider.skipIf(mode !== "offline");
const live = test.provider.skipIf(mode !== "live" || !enabled.incidents);

const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

/** The public feed, as the API answers it: cluster → addresses. */
const FEED = {
  us: ["198.51.100.1", "198.51.100.2", "2001:db8::1"],
  eu: ["203.0.113.5", "198.51.100.2"],
  as: ["192.0.2.9"],
};

offline(
  "monitor IPs: every cluster, a selection, CIDRs, an unknown cluster",
  () =>
    Effect.gen(function* () {
      mock.failNext({ operationId: "ip_list" }, { status: 200, body: FEED, times: 3 });
      const all = yield* sdk(BetterStack.Incidents.monitorIps());
      expect(all.allClusters).toEqual(["as", "eu", "us"]);
      expect(all.ips).toEqual([
        "192.0.2.9",
        "198.51.100.1",
        "198.51.100.2",
        "2001:db8::1",
        "203.0.113.5",
      ]);
      expect(all.cidrs).toContain("2001:db8::1/128");
      expect(all.cidrs).toContain("192.0.2.9/32");

      const some = yield* sdk(BetterStack.Incidents.monitorIps({ clusters: ["eu", "us"] }));
      expect(some.allClusters).toEqual(["as", "eu", "us"]);
      expect(Object.keys(some.byCluster).sort()).toEqual(["eu", "us"]);
      // Deduplicated across clusters.
      expect(some.ips).toEqual(["198.51.100.1", "198.51.100.2", "2001:db8::1", "203.0.113.5"]);

      const miss = yield* sdk(
        Effect.flip(BetterStack.Incidents.monitorIps({ clusters: ["mars"] })),
      );
      expect(miss._tag).toEqual("ReferenceNotFound");
      expect(miss._tag === "ReferenceNotFound" && miss.ref).toEqual("mars");
    }),
  options,
);

offline(
  "Slack integrations: list, by id, by channel name, misses",
  () =>
    Effect.gen(function* () {
      const { id } = mock.seed("incidents", "incidents_slack_integration", {
        slack_channel_name: "incidents",
        slack_team_name: "Acme",
      });
      mock.seed("incidents", "incidents_slack_integration", { slack_channel_name: "general" });
      expect((yield* sdk(BetterStack.Incidents.slackIntegrations())).length).toEqual(2);
      expect((yield* sdk(BetterStack.Incidents.slackIntegration(id))).slackChannelName).toEqual(
        "incidents",
      );
      expect(
        (yield* sdk(BetterStack.Incidents.findSlackIntegration({ channelName: "#incidents" }))).id,
      ).toEqual(id);
      expect(
        yield* sdk(tagOf(BetterStack.Incidents.findSlackIntegration({ channelName: "nope" }))),
      ).toEqual("ReferenceNotFound");
      expect(yield* sdk(tagOf(BetterStack.Incidents.slackIntegration("999999")))).toEqual(
        "ReferenceNotFound",
      );
    }),
  options,
);

offline(
  "integration authorization: found, and a typed miss",
  () =>
    Effect.gen(function* () {
      const { id } = mock.seed("incidents", "incidents_integration_authorization", {
        integration_type: "slack",
        status: "pending",
      });
      expect((yield* sdk(BetterStack.Incidents.integrationAuthorization(id))).status).toEqual(
        "pending",
      );
      expect(yield* sdk(tagOf(BetterStack.Incidents.integrationAuthorization("999999")))).toEqual(
        "ReferenceNotFound",
      );
    }),
  options,
);

live(
  "live, read-only: the monitor IP feed, Slack integrations, an authorization miss",
  () =>
    Effect.gen(function* () {
      const feed = yield* sdk(BetterStack.Incidents.monitorIps());
      expect(feed.allClusters.length).toBeGreaterThan(0);
      expect(feed.ips.length).toBeGreaterThan(0);
      expect(feed.ips.every((ip) => /^[0-9a-f.:]+$/i.test(ip))).toEqual(true);
      const first = feed.allClusters[0]!;
      const one = yield* sdk(BetterStack.Incidents.monitorIps({ clusters: [first] }));
      expect(Object.keys(one.byCluster)).toEqual([first]);
      const slack = yield* sdk(BetterStack.Incidents.slackIntegrations());
      expect(Array.isArray(slack)).toEqual(true);
      expect(yield* sdk(tagOf(BetterStack.Incidents.integrationAuthorization("0")))).toEqual(
        "ReferenceNotFound",
      );
      console.log(
        "REFERENCE-FACTS incidents",
        JSON.stringify({ clusters: feed.allClusters, ips: feed.ips.length, slack: slack.length }),
      );
    }),
  options,
);
