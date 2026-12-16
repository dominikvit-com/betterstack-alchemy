/**
 * The mock's behaviour beyond the documents, as observed on the real APIs,
 * and the Cloud operations the API reference added (credentials, power
 * actions, snapshots), through the real SDK under strict response validation.
 */
import { expect, it } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Account from "../../src/sdk/services/account.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import * as Errors from "../../src/sdk/services/errors.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { failureOf, freshTenant } from "./harness.ts";

const options = { tags: ["unit", "provider:betterstack:mock"], timeout: 30_000 };
const secret = (v: unknown) => Redacted.value(v as Redacted.Redacted<string>);

it.live(
  "credentials are stable until rotated, and refused while busy or destroyed",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("credentials");
      tenant.setPolls({ create_postgres: 1 });
      const pg = yield* run(Cloud.createPostgres({ name: "db", type: "PG1", teamId: "t1" }));
      expect(pg.status).toEqual("provisioning");
      const [busy] = yield* failureOf(run(Cloud.rotatePostgresCredentials({ id: String(pg.id) })));
      expect([busy._tag, busy.body.error.code]).toEqual(["Conflict", "postgres_busy"]);
      yield* run(Cloud.getPostgres({ id: String(pg.id) }));
      yield* run(Cloud.getPostgres({ id: String(pg.id) }));
      const a = yield* run(Cloud.credentialsPostgres({ id: String(pg.id) }));
      const b = yield* run(Cloud.credentialsPostgres({ id: String(pg.id) }));
      expect(secret(a.password)).toEqual(secret(b.password));
      expect(a.user).toEqual("admin");
      expect(secret(a.uri)).toContain(`admin:${secret(a.password)}@`);
      expect(secret(a.uri)).toMatch(/^postgresql:\/\//);
      const rotated = yield* run(Cloud.rotatePostgresCredentials({ id: String(pg.id) }));
      expect(secret(rotated.password)).not.toEqual(secret(a.password));
      expect(
        secret((yield* run(Cloud.credentialsPostgres({ id: String(pg.id) }))).password),
      ).toEqual(secret(rotated.password));
      yield* run(Cloud.deletePostgres({ id: String(pg.id) }));
      // The delete is asynchronous (202): still answering as it was for a poll (the
      // documented statuses list no `deleting`), then `destroyed`.
      expect((yield* run(Cloud.getPostgres({ id: String(pg.id) }))).status).toEqual("running");
      expect((yield* run(Cloud.getPostgres({ id: String(pg.id) }))).status).toEqual("destroyed");
      const [destroyed] = yield* failureOf(run(Cloud.credentialsPostgres({ id: String(pg.id) })));
      expect(destroyed.body.error.code).toEqual("postgres_destroyed");
    }),
  options,
);

it.live(
  "kubeconfig: 409 until the control plane runs, then a kubeconfig for the API URL",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("kubeconfig");
      tenant.setPolls({ create_kubernetes_cluster: 1 });
      const k8s = yield* run(Cloud.createKubernetesCluster({ name: "k", teamId: "t1" }));
      const [early] = yield* failureOf(
        run(Cloud.kubeconfigKubernetesCluster({ id: String(k8s.id) })),
      );
      expect(early._tag).toEqual("KubeconfigNotReady");
      yield* run(Cloud.getKubernetesCluster({ id: String(k8s.id) }));
      const running = yield* run(Cloud.getKubernetesCluster({ id: String(k8s.id) }));
      expect(running.status).toEqual("running");
      const config = yield* run(Cloud.kubeconfigKubernetesCluster({ id: String(k8s.id) }));
      expect(config.server).toEqual(
        `https://${running.endpoint?.hostname}:${running.endpoint?.port}`,
      );
      expect(secret(config.kubeconfig)).toContain(`server: ${config.server}`);
    }),
  options,
);

it.live(
  "server power actions, rescue mode and the public addresses of a running server",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("power");
      tenant.setPolls(0);
      const created = yield* run(
        Cloud.createServer({
          name: "s",
          image: "u",
          serverType: "AM1",
          sshKeys: ["k0"],
          teamId: "t1",
        }),
      );
      const id = String(created.id);
      const server = yield* run(Cloud.getServer({ id }));
      expect(server.ipAddresses?.map((a) => a.type)).toEqual(["ipv4", "ipv6"]);
      expect((yield* run(Cloud.listServerPublicIp({ serverId: id }))).data.length).toEqual(2);
      const [running] = yield* failureOf(run(Cloud.startServer({ id })));
      expect(running.body.error.code).toEqual("server_not_startable");
      expect((yield* run(Cloud.stopServer({ id }))).status).toEqual("stopped");
      expect((yield* run(Cloud.startServer({ id }))).status).toEqual("running");
      const rescue = yield* run(Cloud.enterServerRescue({ id }));
      expect(Redacted.isRedacted(rescue.rescuePassword)).toEqual(true);
      expect((yield* run(Cloud.getServer({ id }))).rescueState).toEqual("active");
      const [twice] = yield* failureOf(run(Cloud.enterServerRescue({ id })));
      expect(twice.body.error.code).toEqual("already_in_rescue");
      yield* run(Cloud.exitServerRescue({ id }));
      expect((yield* run(Cloud.getServer({ id }))).rescueState).toEqual(null);
    }),
  options,
);

it.live(
  "snapshots: nested and flat addresses are one store, scoped to their instance",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("snapshots");
      tenant.setPolls(0);
      const pg = yield* run(Cloud.createPostgres({ name: "db", type: "PG1", teamId: "t1" }));
      const nested = yield* run(
        Cloud.createPostgresSnapshot({ postgresId: String(pg.id), name: "one" }),
      );
      const flat = yield* run(
        Cloud.createFlatPostgresSnapshot({ postgresId: String(pg.id), name: "two" }),
      );
      expect(flat.postgresId).toEqual(String(pg.id));
      const listed = yield* run(Cloud.listPostgresSnapshot({ postgresId: String(pg.id) }));
      expect(listed.data.map((s) => s.id).sort()).toEqual(
        [String(nested.id), String(flat.id)].sort(),
      );
      expect((yield* run(Cloud.getFlatPostgresSnapshot({ id: String(nested.id) }))).name).toEqual(
        "one",
      );
      const [orphan] = yield* failureOf(
        run(Cloud.createFlatPostgresSnapshot({ postgresId: "999999", name: "x" })),
      );
      expect(orphan._tag).toEqual("NotFound");
      yield* run(Cloud.deleteFlatPostgresSnapshot({ id: String(flat.id) }));
      const [gone] = yield* failureOf(
        run(Cloud.getPostgresSnapshot({ postgresId: String(pg.id), id: String(flat.id) })),
      );
      expect(gone._tag).toEqual("NotFound");
    }),
  options,
);

it.live(
  "firewalls: an outbound rule from the start, unique non-blank names, one per server",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("firewalls");
      tenant.setPolls(0);
      const fw = yield* run(Cloud.createFirewall({ name: "edge", teamId: "t1" }));
      const rules = yield* run(Cloud.listFirewallRule({ firewallId: String(fw.id) }));
      expect(rules.data.map((r) => [r.direction, r.protocol, r.portFrom, r.portTo])).toEqual([
        ["outbound", "any", 0, 65535],
      ]);
      const icmp = yield* run(
        Cloud.createFirewallRule({
          firewallId: String(fw.id),
          direction: "inbound",
          ipAddresses: ["0.0.0.0/0"],
          portFrom: 8,
          portTo: 9,
          protocol: "icmp",
        }),
      );
      expect([icmp.portFrom, icmp.portTo]).toEqual([8, null]);
      const [taken] = yield* failureOf(run(Cloud.createFirewall({ name: "edge", teamId: "t1" })));
      expect(taken.message).toEqual("Name has already been taken in this organization");
      const [blank] = yield* failureOf(run(Cloud.createFirewall({ name: "", teamId: "t1" })));
      expect(blank.message).toEqual("Name can't be blank");
      const other = yield* run(Cloud.createFirewall({ name: "other", teamId: "t1" }));
      const server = yield* run(
        Cloud.createServer({
          name: "s",
          image: "u",
          serverType: "AM1",
          sshKeys: ["k0"],
          teamId: "t1",
        }),
      );
      yield* run(Cloud.attachFirewall({ id: String(fw.id), serverId: String(server.id) }));
      const [limit] = yield* failureOf(
        run(Cloud.attachFirewall({ id: String(other.id), serverId: String(server.id) })),
      );
      expect(limit.body.error.code).toEqual("firewall_limit_reached");
    }),
  options,
);

it.live(
  "Incidents/Telemetry/Errors cast values; blank group names and missing update names are refused",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("coerce");
      const group = yield* run(
        Telemetry.createSourceGroup({ name: "", sortIndex: "abc" as unknown as number }),
      );
      expect(group.sortIndex).toEqual(0);
      const cast = yield* run(Incidents.createMonitorGroup({ name: "g", sortIndex: 1.5 }));
      expect(cast.sortIndex).toEqual(1);
      const monitor = yield* run(
        Incidents.createMonitor({
          url: "https://example.com",
          monitorType: "status",
          email: "yes" as unknown as boolean,
        }),
      );
      expect(monitor.email).toEqual(true);
      const [blank] = yield* failureOf(run(Incidents.createHeartbeatGroup({ name: "" })));
      expect(blank.body).toEqual({ errors: { name: ["can't be blank"] } });
      const [unnamed] = yield* failureOf(
        run(
          Telemetry.updateSourceGroup({ id: group.id } as Parameters<
            typeof Telemetry.updateSourceGroup
          >[0]),
        ),
      );
      expect(unnamed.body.requiredAttributes).toEqual(["name"]);
      // Strict validation is a knob away.
      tenant.configure({ coerce: false });
      const [strict] = yield* failureOf(
        run(Incidents.createMonitorGroup({ name: "s", sortIndex: 1.5 })),
      );
      expect(strict._tag).toEqual("UnprocessableEntity");
    }),
  options,
);

it.live(
  "a heartbeat update ignores heartbeat_group_id: null",
  () =>
    Effect.gen(function* () {
      const { run } = freshTenant("hb-group");
      const group = yield* run(Incidents.createHeartbeatGroup({ name: "g" }));
      const hb = yield* run(
        Incidents.createHeartbeat({ name: "h", period: 60, grace: 0, heartbeatGroupId: group.id }),
      );
      const updated = yield* run(Incidents.updateHeartbeat({ id: hb.id, heartbeatGroupId: null }));
      expect(updated.heartbeatGroupId).toEqual(group.id);
    }),
  options,
);

it.live(
  "plan gating (knob plan: free) answers the live 403s",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("plan");
      tenant.configure({ plan: "free" });
      const [grafana] = yield* failureOf(
        run(Incidents.createIncidentsGrafanaIntegration({ name: "g" })),
      );
      expect([grafana._tag, grafana.body.errors]).toEqual([
        "Forbidden",
        "You can't add a Grafana webhook. Please upgrade your account to add Grafana webhooks.",
      ]);
      yield* run(Incidents.createOnCallSchedule({ name: "first" }));
      const [second] = yield* failureOf(run(Incidents.createOnCallSchedule({ name: "second" })));
      expect(second.body.errors).toEqual(
        "Your plan includes one on-call schedule per team. Upgrade your plan to add more.",
      );
    }),
  options,
);

it.live(
  "releases: one per application, filtered by application_id; an unknown application is a 422",
  () =>
    Effect.gen(function* () {
      const { run } = freshTenant("releases");
      const app = yield* run(Errors.createApplication({ name: "a", platform: "bun_errors" }));
      const created = yield* run(
        Errors.createRelease({ version: "v1", applications: [String(app.id)] }),
      );
      expect(created.releases?.map((r) => r.applicationId)).toEqual([String(app.id)]);
      const id = String(created.releases?.[0]?.id);
      expect((yield* run(Errors.getRelease({ id }))).applicationId).toEqual(String(app.id));
      const listed = yield* run(Errors.listRelease({ applicationId: Number(app.id) } as any));
      expect(listed.data.map((r) => r.id)).toEqual([id]);
      expect((yield* run(Errors.listRelease({ applicationId: 424242 } as any))).data).toEqual([]);
      const [unknown] = yield* failureOf(
        run(Errors.createRelease({ version: "v1", applications: ["424242"] })),
      );
      expect(unknown._tag).toEqual("UnprocessableEntity");
    }),
  options,
);

it.live(
  "team ids are t-prefixed, and ids are unique per resource type across parents",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("ids");
      const team = yield* run(Account.createTeam({ name: "ops" }));
      expect(team.id).toMatch(/^t\d+$/);
      tenant.setPolls(0);
      const a = yield* run(Cloud.createPostgres({ name: "a", type: "PG1", teamId: "t1" }));
      const b = yield* run(Cloud.createPostgres({ name: "b", type: "PG1", teamId: "t1" }));
      const sa = yield* run(Cloud.createPostgresSnapshot({ postgresId: String(a.id) }));
      const sb = yield* run(Cloud.createPostgresSnapshot({ postgresId: String(b.id) }));
      expect(sa.id).not.toEqual(sb.id);
    }),
  options,
);

it.live(
  "unique names (from the descriptions): taken until the holder is gone, per scope",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("unique");
      tenant.setPolls({ delete_postgres: 1 });
      const pg = yield* run(Cloud.createPostgres({ name: "db", type: "PG1", teamId: "t1" }));
      const [taken] = yield* failureOf(
        run(Cloud.createPostgres({ name: "db", type: "PG1", teamId: "t1" })),
      );
      expect([taken._tag, taken.body.error.details]).toEqual([
        "ValidationFailed",
        { name: ["has already been taken"] },
      ]);
      // Being deleted still holds the name; once destroyed, it is free.
      yield* run(Cloud.deletePostgres({ id: String(pg.id) }));
      const [deleting] = yield* failureOf(
        run(Cloud.createPostgres({ name: "db", type: "PG1", teamId: "t1" })),
      );
      expect(deleting._tag).toEqual("ValidationFailed");
      tenant.settle();
      yield* run(Cloud.createPostgres({ name: "db", type: "PG1", teamId: "t1" }));
      // Ignoring case (teams); per parent (Kafka topics in two clusters).
      yield* run(Account.createTeam({ name: "Ops" }));
      const [team] = yield* failureOf(run(Account.createTeam({ name: "ops" })));
      expect(team.body.errors).toEqual({ name: ["has already been taken"] });
      tenant.setPolls(0);
      const a = yield* run(Cloud.createKafka({ name: "a", type: "KA1", teamId: "t1" }));
      const b = yield* run(Cloud.createKafka({ name: "b", type: "KA1", teamId: "t1" }));
      yield* run(Cloud.createKafkaTopic({ kafkaId: String(a.id), name: "events" }));
      yield* run(Cloud.createKafkaTopic({ kafkaId: String(b.id), name: "events" }));
      const [topic] = yield* failureOf(
        run(Cloud.createKafkaTopic({ kafkaId: String(a.id), name: "events" })),
      );
      expect(topic._tag).toEqual("ValidationFailed");
      // A status page subdomain is unique across Better Stack: another account can't take it.
      yield* run(
        Incidents.createStatusPage({
          companyName: "A",
          subdomain: "unique-sub",
          timezone: "UTC",
        } as any),
      );
      const other = freshTenant("unique-other");
      const [global] = yield* failureOf(
        other.run(
          Incidents.createStatusPage({
            companyName: "B",
            subdomain: "unique-sub",
            timezone: "UTC",
          } as any),
        ),
      );
      expect(global.body.errors).toEqual({ subdomain: ["has already been taken"] });
    }),
  options,
);

it.live(
  "asynchronous deletes (202) answer for the operation's polls, then are gone or destroyed",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("async-delete");
      tenant.setPolls({ create_volume: 0, create_server: 0, delete_volume: 2, detach_volume: 0 });
      const server = yield* run(
        Cloud.createServer({
          name: "s",
          image: "u",
          serverType: "AM1",
          sshKeys: ["k0"],
          teamId: "t1",
        }),
      );
      const volume = yield* run(
        Cloud.createVolume({ name: "v", serverId: String(server.id), sizeGb: 1 }),
      );
      const id = String(volume.id);
      yield* run(Cloud.detachVolume({ id }));
      yield* run(Cloud.deleteVolume({ id }));
      expect((yield* run(Cloud.getVolume({ id }))).status).toEqual("deleting");
      expect((yield* run(Cloud.listVolume({}))).data.map((v) => v.status)).toEqual(["deleting"]);
      expect((yield* run(Cloud.getVolume({ id }))).status).toEqual("destroyed");
      // A snapshot create is documented as asynchronous: `pending`, then `available`.
      tenant.setPolls({ create_snapshot: 1 });
      const snap = yield* run(Cloud.createSnapshot({ serverId: String(server.id) }));
      expect(snap.status).toEqual("pending");
      yield* run(Cloud.getSnapshot({ id: String(snap.id) }));
      expect((yield* run(Cloud.getSnapshot({ id: String(snap.id) }))).status).toEqual("available");
    }),
  options,
);

it.live(
  "SSH keys: attach/detach with all, and a destroyed server no longer holds its keys",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("ssh-all");
      tenant.setPolls(0);
      const key =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIG81tqI+zB0rr7Ev1uyJdlbOIMcC5MV2ClanuIYlS6V0 t";
      yield* run(Cloud.createSshKey({ slug: "k", publicKey: key, teamId: "t1" }));
      const s1 = String(
        (yield* run(
          Cloud.createServer({
            name: "s1",
            image: "u",
            serverType: "AM1",
            sshKeys: ["k0"],
            teamId: "t1",
          }),
        )).id,
      );
      const s2 = String(
        (yield* run(
          Cloud.createServer({
            name: "s2",
            image: "u",
            serverType: "AM1",
            sshKeys: ["k0"],
            teamId: "t1",
          }),
        )).id,
      );
      yield* run(Cloud.stopServer({ id: s2 }));
      const attached = yield* run(Cloud.attachSshKey({ slug: "k", all: true } as any));
      expect((attached as any).servers).toEqual({
        queued: [s1],
        skipped: [{ serverId: s2, reason: "server_not_running" }],
      });
      expect((yield* run(Cloud.getServer({ id: s1 }))).sshKeys).toEqual(["k0", "k"]);
      const detached = yield* run(Cloud.detachSshKey({ slug: "k", all: true } as any));
      expect((detached as any).servers.queued).toEqual([s1]);
      expect((yield* run(Cloud.getServer({ id: s1 }))).sshKeys).toEqual(["k0"]);

      // Held by a running server: refused. Destroyed with the key: still listed, detach 404s,
      // and the key can go (live, 2026-12-16; `destroyedHolderPurge` brings the old refusal back).
      yield* run(Cloud.attachSshKey({ slug: "k", serverIds: [s1] }));
      const [running] = yield* failureOf(run(Cloud.deleteSshKey({ slug: "k" })));
      expect(running.body.error.code).toEqual("ssh_key_in_use");
      yield* run(Cloud.deleteServer({ id: s1 }));
      tenant.settle();
      expect((yield* run(Cloud.getServer({ id: s1 }))).sshKeys).toEqual(["k0", "k"]);
      const [gone] = yield* failureOf(run(Cloud.detachSshKey({ slug: "k", serverIds: [s1] })));
      expect(gone._tag).toEqual("NotFound");
      tenant.configure({ destroyedHolderPurge: 1 });
      const [inUse] = yield* failureOf(run(Cloud.deleteSshKey({ slug: "k" })));
      expect(inUse.body.error.code).toEqual("ssh_key_in_use");
      yield* run(Cloud.deleteSshKey({ slug: "k" }));
    }),
  options,
);

it.live(
  "listLag: a new object is missing from the next lists, then shows",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("lag");
      tenant.configure({ listLag: 2 });
      const group = yield* run(Incidents.createMonitorGroup({ name: "lagging" }));
      expect((yield* run(Incidents.listMonitorGroup({}))).data).toEqual([]);
      expect((yield* run(Incidents.listMonitorGroup({}))).data).toEqual([]);
      expect((yield* run(Incidents.listMonitorGroup({}))).data.map((g) => g.id)).toEqual([
        group.id,
      ]);
      expect((yield* run(Incidents.getMonitorGroup({ id: group.id }))).name).toEqual("lagging");
    }),
  options,
);
