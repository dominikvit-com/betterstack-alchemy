/**
 * The mock itself, through the real SDK operations under strict response
 * validation: envelopes, validation errors, NotFound/Unauthorized, both
 * pagination styles, parent/child scoping, the async-provisioning
 * lifecycle, the Cloud core in-place actions, failure injection and request
 * recording.
 */
import { expect, it } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as Retry from "../../src/sdk/retry.ts";
import * as Account from "../../src/sdk/services/account.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import * as Errors from "../../src/sdk/services/errors.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { failureOf, freshTenant } from "./harness.ts";
import { loadModels } from "./model.ts";

const options = { tags: ["unit", "provider:betterstack:mock"], timeout: 30_000 };

const sshKey = (slug: string) =>
  Cloud.createSshKey({ slug, publicKey: "ssh-ed25519 AAAA test", teamId: "t1" });
const server = (name: string, sshKeys: string[] = []) =>
  Cloud.createServer({ name, image: "ubuntu-24.04", serverType: "AM1", sshKeys, teamId: "t1" });

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

it("routes every operation of every document to itself", () => {
  const { server } = freshTenant("routes");
  const misrouted: string[] = [];
  let count = 0;
  for (const [, api] of loadModels()) {
    for (const op of api.doc.operations) {
      count++;
      const path = op.path.replace(/\{([^}]+)\}/g, (_, v: string) => `x-${v}`);
      const routed = server.route(api, op.method, path);
      if (routed?.op !== op) misrouted.push(`${op.operationId} -> ${routed?.op.operationId}`);
    }
  }
  expect(misrouted).toEqual([]);
  expect(count > 600).toEqual(true);
});

// ---------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------

it.live(
  "round-trips a JSON:API resource: create 201, get, update, list, delete 204, then NotFound",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("envelope");
      const created = yield* run(
        Incidents.createMonitor({
          url: "https://example.com/health",
          monitorType: "status",
          pronounceableName: "Health",
          checkFrequency: 60,
          requestHeaders: [{ name: "X-Probe", value: "1" }],
          authPassword: Redacted.make("hunter2"),
        }),
      );
      expect(created.id).toEqual("1001");
      expect(created.pronounceableName).toEqual("Health");
      expect(created.checkFrequency).toEqual(60);
      // Computed members are synthesized from the response schema.
      expect(created.teamName).toEqual("Mock team");
      expect(typeof created.createdAt).toEqual("string");
      expect(created.paused).toEqual(false);
      // Nested read-only ids are assigned and stay stable.
      const headerId = created.requestHeaders?.[0]?.id;
      expect(typeof headerId).toEqual("string");
      // A write-only member is never returned.
      expect("authPassword" in created).toEqual(false);

      const wire = tenant.requests({ operationId: "create_monitor" })[0]!;
      expect(wire.status).toEqual(201);
      expect(wire.body).toEqual({
        url: "https://example.com/health",
        monitor_type: "status",
        pronounceable_name: "Health",
        check_frequency: 60,
        request_headers: [{ name: "X-Probe", value: "1" }],
        auth_password: "hunter2",
      });

      const got = yield* run(Incidents.getMonitor({ id: created.id }));
      expect(got.requestHeaders?.[0]?.id).toEqual(headerId);
      expect(got.createdAt).toEqual(created.createdAt);

      const updated = yield* run(Incidents.updateMonitor({ id: created.id, paused: true }));
      expect(updated.paused).toEqual(true);
      expect(updated.pronounceableName).toEqual("Health");
      expect(tenant.get("incidents", "monitor", created.id)?.attributes.paused).toEqual(true);

      const listed = yield* run(Incidents.listMonitor({}));
      expect(listed.data.map((m) => m.id)).toEqual([created.id]);

      yield* run(Incidents.deleteMonitor({ id: created.id }));
      expect(tenant.requests({ operationId: "delete_monitor" })[0]!.status).toEqual(204);
      const [gone] = yield* failureOf(run(Incidents.getMonitor({ id: created.id })));
      expect(gone._tag).toEqual("NotFound");
      expect(gone.message).toEqual("Resource with provided ID was not found");
    }),
  options,
);

it.live(
  "answers Cloud objects flat, with the availability zone as the host",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("flat");
      const network = yield* run(
        Cloud.createNetwork({
          name: "net",
          ipPrefix: "10.0.0.0",
          ipPrefixLength: 16,
          teamId: "t1",
        }),
      );
      expect(network.name).toEqual("net");
      expect(network.ipPrefixLength).toEqual(16);
      const [request] = tenant.requests({ operationId: "create_network" });
      expect(request!.zone).toEqual("us-west-2a");
      expect(request!.path).toEqual("/v1/networks");
      // Another zone is another account.
      const [missing] = yield* failureOf(
        run(Cloud.getNetwork({ id: String(network.id), availabilityZone: "eu-central-1a" })),
      );
      expect(missing._tag).toEqual("NotFound");
      expect(missing.body.error.code).toEqual("not_found");
    }),
  options,
);

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

it.live(
  "validates create bodies and answers each API's 422 shape",
  () =>
    Effect.gen(function* () {
      const { run } = freshTenant("validation");
      // Incidents: enum membership -> invalid_attributes + allowed_values.
      const [invalid] = yield* failureOf(
        run(Incidents.createMonitor({ url: "https://example.com", monitorType: "telepathy" })),
      );
      expect(invalid._tag).toEqual("UnprocessableEntity");
      expect(invalid.body.invalidAttributes).toEqual(["monitor_type"]);
      expect(invalid.body.allowedValues.monitor_type).toContain("status");
      expect(invalid.message).toEqual("monitor_type: is not included in the list");

      // Required members -> required_attributes.
      const [missing] = yield* failureOf(run(Telemetry.createSource({} as any)));
      expect(missing._tag).toEqual("UnprocessableEntity");
      expect(missing.body.requiredAttributes).toContain("name");

      // Cloud: { error: { code, message, details } }.
      const [cloud] = yield* failureOf(
        run(
          Cloud.createFirewallRule({
            firewallId: String((yield* run(Cloud.createFirewall({ name: "fw", teamId: "t1" }))).id),
            direction: "sideways",
            ipAddresses: ["0.0.0.0/0"],
            portFrom: 22,
            protocol: "tcp",
          }),
        ),
      );
      expect(cloud._tag).toEqual("ValidationFailed");
      expect(cloud.body.error.code).toEqual("validation_failed");
      expect(cloud.body.error.details).toEqual({ direction: ["is not included in the list"] });
    }),
  options,
);

it.live(
  "rejects request members the schema does not declare (knob: rejectUnknownFields)",
  () =>
    Effect.gen(function* () {
      // The SDK never sends unmodeled members, so this goes over the wire directly.
      const { server, token, tenant } = freshTenant("unknown");
      const post = () =>
        Effect.promise(() =>
          fetch(`${server.endpoints().incidents}/api/v3/monitors`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ url: "https://example.com", colour: "red" }),
          }),
        );
      const refused = yield* post();
      expect(refused.status).toEqual(422);
      expect(yield* Effect.promise(() => refused.json())).toEqual({
        errors: { colour: ["is not a known attribute"] },
        invalid_attributes: ["colour"],
      });
      tenant.configure({ rejectUnknownFields: false });
      expect((yield* post()).status).toEqual(201);
    }),
  options,
);

it.live(
  "enforces the constraints the Cloud documents state in prose (knob: semanticValidation)",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("semantics");
      const [key] = yield* failureOf(
        run(Cloud.createSshKey({ slug: "k", publicKey: "not a key", teamId: "t1" })),
      );
      expect(key._tag).toEqual("ValidationFailed");
      expect(key.body.error.details).toEqual({ public_key: ["is not a valid OpenSSH public key"] });
      const [net] = yield* failureOf(
        run(
          Cloud.createNetwork({
            name: "n",
            ipPrefix: "10.0.0.0",
            ipPrefixLength: 33,
            teamId: "t1",
          }),
        ),
      );
      expect(net.body.error.details).toEqual({
        ip_prefix_length: ["doesn't fit the address family of ip_prefix"],
      });
      const fw = String((yield* run(Cloud.createFirewall({ name: "f", teamId: "t1" }))).id);
      const [rule] = yield* failureOf(
        run(
          Cloud.createFirewallRule({
            firewallId: fw,
            direction: "inbound",
            ipAddresses: [],
            portFrom: 443,
            portTo: 80,
            protocol: "tcp",
          }),
        ),
      );
      expect(rule.body.error.details).toEqual({
        ip_addresses: ["can't be empty"],
        port_to: ["must be at least port_from"],
      });
      tenant.configure({ semanticValidation: false });
      yield* run(Cloud.createSshKey({ slug: "k", publicKey: "not a key", teamId: "t1" }));
    }),
  options,
);

it.live(
  "answers 401 in the API's own shape for an unknown token",
  () =>
    Effect.gen(function* () {
      const { layer } = freshTenant("auth");
      const [incidents] = yield* failureOf(
        Incidents.getMonitor({ id: "1" }).pipe(
          Retry.none,
          Effect.provide(layer({ token: "nope" })),
        ),
      );
      expect(incidents._tag).toEqual("Unauthorized");
      expect(incidents.message).toEqual("Invalid Team API token.");
      const [cloud] = yield* failureOf(
        Cloud.getServer({ id: "1" }).pipe(Retry.none, Effect.provide(layer({ token: "nope" }))),
      );
      expect(cloud._tag).toEqual("Unauthorized");
      expect(cloud.message).toEqual("Invalid API token.");
    }),
  options,
);

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

it.live(
  "paginates by pagination.next and by page/per_page + meta.total, honouring per_page maxima",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("pages");
      for (let i = 0; i < 5; i++) {
        yield* run(Incidents.createHeartbeat({ name: `hb-${i}`, period: 60, grace: 0 }));
        yield* run(
          Cloud.createPlacementGroup({ name: `pg-${i}`, placementType: "spread", teamId: "t1" }),
        );
      }
      const heartbeats = Array.from(
        yield* run(Stream.runCollect(Incidents.listHeartbeat.items({ perPage: 2 }))),
      );
      expect(heartbeats.map((h) => h.name)).toEqual(["hb-0", "hb-1", "hb-2", "hb-3", "hb-4"]);
      expect(tenant.requests({ operationId: "list_heartbeat" }).map((r) => r.query)).toEqual([
        { per_page: "2" },
        { per_page: "2", page: "2" },
        { per_page: "2", page: "3" },
      ]);
      const first = yield* run(Incidents.listHeartbeat({ perPage: 2 }));
      expect(first.pagination?.next).toContain("page=2");

      const groups = Array.from(
        yield* run(Stream.runCollect(Cloud.listPlacementGroup.items({ perPage: 2 }))),
      );
      expect(groups.map((g) => g.name)).toEqual(["pg-0", "pg-1", "pg-2", "pg-3", "pg-4"]);
      const page = yield* run(Cloud.listPlacementGroup({ perPage: 2, page: 3 }));
      expect(page.data.length).toEqual(1);
      expect(page.meta?.total).toEqual(5);

      // per_page above the documented maximum is capped (Incidents: 250).
      for (let i = 5; i < 260; i++) {
        tenant.seed("incidents", "heartbeat", { name: `hb-${i}`, period: 60, grace: 0 });
      }
      const capped = yield* run(Incidents.listHeartbeat({ perPage: 1000 }));
      expect(capped.data.length).toEqual(250);
    }),
  options,
);

// ---------------------------------------------------------------------------
// Parent / child
// ---------------------------------------------------------------------------

it.live(
  "scopes children to their parent: a missing parent is 404, a parent's delete removes them",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("scope");
      const a = yield* run(Cloud.createFirewall({ name: "a", teamId: "t1" }));
      const b = yield* run(Cloud.createFirewall({ name: "b", teamId: "t1" }));
      const rule = {
        direction: "inbound",
        ipAddresses: ["0.0.0.0/0"],
        portFrom: 22,
        protocol: "tcp",
      };
      const ruleA = yield* run(Cloud.createFirewallRule({ firewallId: String(a.id), ...rule }));
      yield* run(Cloud.createFirewallRule({ firewallId: String(b.id), ...rule, portFrom: 443 }));

      const listA = yield* run(Cloud.listFirewallRule({ firewallId: String(a.id) }));
      // Every new firewall has the allow-all outbound rule (live), then ours.
      expect(listA.data.map((r) => `${r.direction}/${r.protocol}`)).toEqual([
        "outbound/any",
        "inbound/tcp",
      ]);
      expect(listA.data.map((r) => r.id)).toContain(ruleA.id);
      // Rule responses never carry `firewall_id` (live), though the spec declares it.
      expect(listA.data.every((r) => r.firewallId === undefined)).toEqual(true);
      // The parent derives its read-only `rules` from the children.
      const fwA = yield* run(Cloud.getFirewall({ id: String(a.id) }));
      expect(fwA.rules?.map((r) => r.portFrom)).toEqual([0, 22]);
      // A rule addressed under the wrong parent does not exist.
      const [wrong] = yield* failureOf(
        run(Cloud.deleteFirewallRule({ firewallId: String(b.id), id: String(ruleA.id) })),
      );
      expect(wrong._tag).toEqual("NotFound");
      const [orphan] = yield* failureOf(
        run(Cloud.createFirewallRule({ firewallId: "999999", ...rule })),
      );
      expect(orphan._tag).toEqual("NotFound");

      yield* run(Cloud.deleteFirewall({ id: String(a.id) }));
      expect(tenant.get("cloud", "firewall_rule", String(ruleA.id))).toBeUndefined();
      const [gone] = yield* failureOf(run(Cloud.listFirewallRule({ firewallId: String(a.id) })));
      expect(gone._tag).toEqual("NotFound");
    }),
  options,
);

// ---------------------------------------------------------------------------
// Async provisioning
// ---------------------------------------------------------------------------

it.live(
  "simulates x-wait: a server is starting for N polls, then running; delete keeps answering destroyed",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("wait");
      tenant.setPolls({ create_server: 2 });
      const created = yield* run(server("web"));
      expect(created.status).toEqual("starting");
      const id = String(created.id);
      const seen: unknown[] = [];
      for (let i = 0; i < 4; i++) seen.push((yield* run(Cloud.getServer({ id }))).status);
      expect(seen).toEqual(["starting", "starting", "running", "running"]);

      // Rescale: in progress for one poll, then the requested type and the status it had before.
      yield* run(Cloud.rescaleServer({ id, serverType: "AM2" }));
      const during = yield* run(Cloud.getServer({ id }));
      expect(during.serverType).toEqual("AM1");
      expect(during.status).not.toEqual("running");
      const after = yield* run(Cloud.getServer({ id }));
      expect(after.serverType).toEqual("AM2");
      expect(after.status).toEqual("running");

      yield* run(Cloud.deleteServer({ id }));
      // Deletes are asynchronous (202): the server answers as it was for a poll (its
      // status lists no `deleting`) and is listed until it is gone.
      expect((yield* run(Cloud.getServer({ id }))).status).toEqual("running");
      expect((yield* run(Cloud.getServer({ id }))).status).toEqual("destroyed");
      expect((yield* run(Cloud.listServer({}))).data).toEqual([]);
      // Knob: how many reads the destroyed server keeps answering.
      tenant.configure({ goneReads: 0 });
      const other = yield* run(server("db"));
      yield* run(Cloud.deleteServer({ id: String(other.id) }));
      yield* run(Cloud.getServer({ id: String(other.id) })); // still being deleted
      const [notFound] = yield* failureOf(run(Cloud.getServer({ id: String(other.id) })));
      expect(notFound._tag).toEqual("NotFound");
    }),
  options,
);

// ---------------------------------------------------------------------------
// Cloud core actions
// ---------------------------------------------------------------------------

it.live(
  "attaches and detaches a volume; an attached volume can't be deleted",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("volume");
      tenant.setPolls(0);
      const web = String((yield* run(server("web"))).id);
      const db = String((yield* run(server("db"))).id);
      const volume = yield* run(Cloud.createVolume({ name: "data", serverId: web, sizeGb: 10 }));
      const id = String(volume.id);
      expect((yield* run(Cloud.getVolume({ id }))).serverId).toEqual(web);
      expect((yield* run(Cloud.getVolume({ id }))).status).toEqual("attached");

      const [attached] = yield* failureOf(run(Cloud.deleteVolume({ id })));
      expect(attached._tag).toEqual("VolumeAttached");
      expect(attached.body.error.code).toEqual("volume_attached");

      tenant.setPolls(1);
      yield* run(Cloud.detachVolume({ id }));
      expect((yield* run(Cloud.getVolume({ id }))).status).toEqual("detaching");
      const detached = yield* run(Cloud.getVolume({ id }));
      expect(detached.status).toEqual("available");
      expect(detached.serverId).toEqual(null);

      yield* run(Cloud.attachVolume({ id, serverId: db }));
      yield* run(Cloud.getVolume({ id }));
      const moved = yield* run(Cloud.getVolume({ id }));
      expect([moved.status, moved.serverId]).toEqual(["attached", db]);

      yield* run(Cloud.resizeVolume({ id, sizeGb: 20 }));
      yield* run(Cloud.getVolume({ id }));
      expect((yield* run(Cloud.getVolume({ id }))).sizeGb).toEqual(20);

      yield* run(Cloud.detachVolume({ id }));
      yield* run(Cloud.getVolume({ id }));
      yield* run(Cloud.getVolume({ id }));
      yield* run(Cloud.deleteVolume({ id }));
      // `delete_volume` documents an x-wait: `deleting`, then `destroyed`.
      expect((yield* run(Cloud.getVolume({ id }))).status).toEqual("deleting");
      expect((yield* run(Cloud.getVolume({ id }))).status).toEqual("destroyed");
    }),
  options,
);

it.live(
  "attaches SSH keys, networks, firewalls and reserved IPs to servers",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("attach");
      tenant.setPolls(0);
      yield* run(sshKey("deploy"));
      yield* run(sshKey("ops"));
      const web = String((yield* run(server("web", ["deploy"]))).id);
      const network = String(
        (yield* run(
          Cloud.createNetwork({
            name: "n",
            ipPrefix: "10.0.0.0",
            ipPrefixLength: 16,
            teamId: "t1",
          }),
        )).id,
      );
      const firewall = String((yield* run(Cloud.createFirewall({ name: "f", teamId: "t1" }))).id);
      const ip = String((yield* run(Cloud.createReservedIp({ type: "ipv4", teamId: "t1" }))).id);

      yield* run(Cloud.attachSshKey({ slug: "ops", serverIds: [web] }));
      yield* run(Cloud.attachNetwork({ id: network, serverId: web }));
      yield* run(Cloud.attachFirewall({ id: firewall, serverId: web }));
      yield* run(Cloud.assignReservedIp({ id: ip, serverId: web }));
      const attached = yield* run(Cloud.getServer({ id: web }));
      expect(attached.sshKeys).toEqual(["deploy", "ops"]);
      expect(attached.networkIds).toEqual([network]);
      expect(attached.firewallIds).toEqual([firewall]);
      // reserved_ip_ids is write-only on the server; the reserved IP names its server.
      expect((yield* run(Cloud.getReservedIp({ id: ip }))).serverId).toEqual(web);
      expect(tenant.get("cloud", "server", web)?.attributes.reserved_ip_ids).toEqual([ip]);

      // A reserved IP in use can't be deleted.
      const [inUse] = yield* failureOf(run(Cloud.deleteReservedIp({ id: ip })));
      expect(inUse._tag).toEqual("ReservationInUse");
      expect(inUse.body.error.code).toEqual("reservation_in_use");

      yield* run(Cloud.detachSshKey({ slug: "ops", serverIds: [web] }));
      yield* run(Cloud.detachNetwork({ id: network, serverId: web }));
      yield* run(Cloud.detachFirewall({ id: firewall, serverId: web }));
      yield* run(Cloud.unassignReservedIp({ id: ip }));
      const detached = yield* run(Cloud.getServer({ id: web }));
      expect(detached.sshKeys).toEqual(["deploy"]);
      expect(detached.networkIds).toEqual([]);
      expect(detached.firewallIds).toEqual([]);
      expect((yield* run(Cloud.getReservedIp({ id: ip }))).serverId).toEqual(null);
      yield* run(Cloud.deleteReservedIp({ id: ip }));

      // Attaching to a server that does not exist is a 404.
      const [noServer] = yield* failureOf(
        run(Cloud.attachNetwork({ id: network, serverId: "424242" })),
      );
      expect(noServer._tag).toEqual("NotFound");
    }),
  options,
);

it.live(
  "refuses an SSH key's delete while a server holds it, even after the server is gone",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("ssh-hold");
      tenant.setPolls(0);
      yield* run(sshKey("held"));
      const web = String((yield* run(server("web", ["held"]))).id);
      const [held] = yield* failureOf(run(Cloud.deleteSshKey({ slug: "held" })));
      expect(held._tag).toEqual("SshKeyInUse");
      yield* run(Cloud.deleteServer({ id: web }));
      const [still] = yield* failureOf(run(Cloud.deleteSshKey({ slug: "held" })));
      expect(still._tag).toEqual("SshKeyInUse");

      // Released first, the key goes.
      yield* run(sshKey("free"));
      const db = String((yield* run(server("db", ["free"]))).id);
      yield* run(Cloud.detachSshKey({ slug: "free", serverIds: [db] }));
      yield* run(Cloud.deleteServer({ id: db }));
      yield* run(Cloud.deleteSshKey({ slug: "free" }));
      // The slug stays reserved for one create after the delete (knob: reservedCreates).
      const [reserved] = yield* failureOf(run(sshKey("free")));
      expect(reserved._tag).toEqual("ValidationFailed");
      expect(reserved.body.error.details).toEqual({ slug: ["has already been taken"] });
      const again = yield* run(sshKey("free"));
      expect(again.slug).toEqual("free");
    }),
  options,
);

it.live(
  "keeps a destroyed server's reserved IPs in use once, and reserved for one create",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("reserved-ip");
      tenant.setPolls(0);
      const ip = String((yield* run(Cloud.createReservedIp({ type: "ipv4", teamId: "t1" }))).id);
      const web = yield* run(
        Cloud.createServer({
          name: "web",
          image: "u",
          serverType: "AM1",
          sshKeys: [],
          teamId: "t1",
          reservedIpIds: [ip],
        }),
      );
      yield* run(Cloud.deleteServer({ id: String(web.id) }));
      const [inUse] = yield* failureOf(run(Cloud.deleteReservedIp({ id: ip })));
      expect(inUse._tag).toEqual("ReservationInUse");
      const [taken] = yield* failureOf(
        run(
          Cloud.createServer({
            name: "web2",
            image: "u",
            serverType: "AM1",
            sshKeys: [],
            teamId: "t1",
            reservedIpIds: [ip],
          }),
        ),
      );
      expect(taken._tag).toEqual("ValidationFailed");
      expect(taken.body.error.details).toEqual({
        reserved_ip_ids: [`${ip} is already attached to another server`],
      });
      yield* run(Cloud.deleteReservedIp({ id: ip }));
    }),
  options,
);

it.live(
  "keeps a deleted node pool's name reserved in its own cluster only",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("node-pool");
      tenant.setPolls(0);
      const a = String((yield* run(Cloud.createKubernetesCluster({ name: "a", teamId: "t1" }))).id);
      const b = String((yield* run(Cloud.createKubernetesCluster({ name: "b", teamId: "t1" }))).id);
      const pool = (cluster: string) =>
        Cloud.createKubernetesNodePool({
          kubernetesClusterId: cluster,
          name: "workers",
          serverType: "AM1",
        });
      const first = yield* run(pool(a));
      yield* run(Cloud.deleteKubernetesNodePool({ kubernetesClusterId: a, id: String(first.id) }));
      // Gone while still answering.
      const gone = yield* run(
        Cloud.getKubernetesNodePool({ kubernetesClusterId: a, id: String(first.id) }),
      );
      expect(gone.status).toEqual("destroyed");
      yield* run(pool(b));
      const [reserved] = yield* failureOf(run(pool(a)));
      expect(reserved.body.error.details).toEqual({
        name: ["is already used by another node pool in this cluster"],
      });
      yield* run(pool(a));
    }),
  options,
);

it.live(
  "derives load balancer services/targets, placement group servers and server private IPs",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("derived");
      tenant.setPolls(0);
      const lb = String(
        (yield* run(Cloud.createLoadBalancer({ name: "lb", type: "LB1", teamId: "t1" }))).id,
      );
      yield* run(
        Cloud.createLoadBalancerService({
          loadBalancerId: lb,
          listenPort: 80,
          destinationPort: 8080,
          protocol: "http",
        }),
      );
      const web = String((yield* run(server("web"))).id);
      yield* run(
        Cloud.createLoadBalancerTarget({ loadBalancerId: lb, type: "server", serverId: web }),
      );
      const got = yield* run(Cloud.getLoadBalancer({ id: lb }));
      expect(got.services?.map((s) => s.listenPort)).toEqual([80]);
      expect(got.targets?.map((t) => t.serverId)).toEqual([web]);

      const pg = String(
        (yield* run(
          Cloud.createPlacementGroup({ name: "pg", placementType: "spread", teamId: "t1" }),
        )).id,
      );
      const placed = String(
        (yield* run(
          Cloud.createServer({
            name: "p",
            image: "u",
            serverType: "AM1",
            sshKeys: [],
            teamId: "t1",
            placementGroupId: pg,
          }),
        )).id,
      );
      expect((yield* run(Cloud.getPlacementGroup({ id: pg }))).serverIds).toEqual([placed]);

      const net = String(
        (yield* run(
          Cloud.createNetwork({
            name: "n",
            ipPrefix: "10.0.0.0",
            ipPrefixLength: 16,
            teamId: "t1",
          }),
        )).id,
      );
      // The server must be attached to the network first.
      const [unattached] = yield* failureOf(
        run(Cloud.createServerPrivateIp({ serverId: web, networkId: net })),
      );
      expect(unattached._tag).toEqual("ValidationFailed");
      yield* run(Cloud.attachNetwork({ id: net, serverId: web }));
      const pip = yield* run(
        Cloud.createServerPrivateIp({ serverId: web, networkId: net, ipAddress: "10.0.0.5" }),
      );
      expect(pip.serverId).toEqual(web);
      const withIp = yield* run(Cloud.getServer({ id: web }));
      expect(withIp.privateIps?.length).toEqual(1);
      // Deleting the server removes its private IPs (gone with the parent).
      yield* run(Cloud.deleteServer({ id: web }));
      expect(tenant.get("cloud", "server_private_ip", String(pip.id))).toBeUndefined();
    }),
  options,
);

// ---------------------------------------------------------------------------
// Quirks outside Cloud
// ---------------------------------------------------------------------------

it.live(
  "team members: keyed by e-mail, create answers 200 with the existing one, change-role, delete by ?email",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("members");
      const first = yield* run(
        Account.createTeamMember({ email: "ada@example.com", role: "member" }),
      );
      const again = yield* run(
        Account.createTeamMember({ email: "ada@example.com", role: "admin" }),
      );
      expect(again.id).toEqual(first.id);
      expect(tenant.requests({ operationId: "create_team_member" }).map((r) => r.status)).toEqual([
        201, 200,
      ]);
      expect(tenant.get("account", "team_member", first.id)?.attributes.role).toEqual("member");

      const found = yield* run(Account.listTeamMember({ email: "ADA@example.com" }));
      expect(found.data.map((m) => m.id)).toEqual([first.id]);
      yield* run(Account.updateTeamMember({ email: "ada@example.com", roleId: "42" }));
      expect(tenant.get("account", "team_member", first.id)?.attributes.role_id).toEqual("42");
      yield* run(Account.deleteTeamMember({ email: "ada@example.com" }));
      // `?email=` answers the one member (`{ data: {...} }`), or 404 once it is gone.
      const [gone] = yield* failureOf(run(Account.listTeamMember({ email: "ada@example.com" })));
      expect(gone._tag).toEqual("NotFound");
      // Per team: the same address in another team is another member.
      const other = yield* run(
        Account.createTeamMember({ email: "ada@example.com", teamId: "t2" }),
      );
      const again2 = yield* run(
        Account.createTeamMember({ email: "ada@example.com", teamId: "t3" }),
      );
      expect(again2.id).not.toEqual(other.id);
    }),
  options,
);

it.live(
  "on-call rotation: a replacing create at the schedule's address, id = the schedule's id",
  () =>
    Effect.gen(function* () {
      const { run } = freshTenant("rotation");
      const schedule = yield* run(Incidents.createOnCallSchedule({ name: "Primary" }));
      const rotation = {
        id: schedule.id,
        users: ["ada@example.com"],
        rotationLength: 1,
        rotationInterval: "week",
        startRotationsAt: "2030-01-01T00:00:00Z",
      };
      yield* run(Incidents.createOnCallRotation(rotation));
      yield* run(Incidents.createOnCallRotation({ ...rotation, rotationLength: 2 }));
      const got = yield* run(Incidents.getOnCallRotation({ id: schedule.id }));
      expect(got.rotationLength).toEqual(2);
      yield* run(Incidents.deleteOnCallRotation({ id: schedule.id }));
      const [gone] = yield* failureOf(run(Incidents.getOnCallRotation({ id: schedule.id })));
      expect(gone._tag).toEqual("NotFound");
    }),
  options,
);

it.live(
  "refuses a delete the catalog says needs force=true without it",
  () =>
    Effect.gen(function* () {
      const { run } = freshTenant("force");
      const app = yield* run(Errors.createApplication({ name: "app", platform: "bun_errors" }));
      const [refused] = yield* failureOf(run(Errors.deleteApplication({ id: app.id })));
      expect(refused._tag).toEqual("UnprocessableEntity");
      yield* run(Errors.deleteApplication({ id: app.id, force: true }));
    }),
  options,
);

it.live(
  "take-over resources are seeded; reads find them",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("seed");
      const { id } = tenant.seed("errors", "Errors.SlackIntegration", {
        slack_channel_name: "#errors",
      });
      const got = yield* run(Errors.getErrorsSlackIntegration({ id }));
      expect(got.slackChannelName).toEqual("#errors");
      const updated = yield* run(
        Errors.updateErrorsSlackIntegration({ id, occurrenceThresholdCount: 5 }),
      );
      expect(updated.occurrenceThresholdCount).toEqual(5);
    }),
  options,
);

// ---------------------------------------------------------------------------
// Steering
// ---------------------------------------------------------------------------

it.live(
  "injects the next response (status + body, or a delay) for a matching operation",
  () =>
    Effect.gen(function* () {
      const { run, tenant, layer } = freshTenant("inject");
      tenant.failNext({ operationId: "list_monitor" }, { status: 429 });
      const [throttled] = yield* failureOf(run(Incidents.listMonitor({})));
      expect(throttled._tag).toEqual("TooManyRequests");
      // One-shot: the next call goes through.
      expect((yield* run(Incidents.listMonitor({}))).data).toEqual([]);

      // Retried by a retry policy (the injected 429 carries retry-after: 0).
      tenant.failNext({ operationId: "list_monitor" }, { status: 503, times: 2 });
      const retried = yield* Incidents.listMonitor({}).pipe(
        Retry.policy({ while: (e) => (e as any)._tag === "ServiceUnavailable" }),
        Effect.provide(layer()),
      );
      expect(retried.data).toEqual([]);

      tenant.failNext(
        { api: "cloud", method: "DELETE", path: /^\/v1\/networks\// },
        { status: 409, body: { error: { code: "network_in_use", message: "busy" } } },
      );
      const net = yield* run(
        Cloud.createNetwork({ name: "n", ipPrefix: "10.0.0.0", ipPrefixLength: 16, teamId: "t1" }),
      );
      const [conflict] = yield* failureOf(run(Cloud.deleteNetwork({ id: String(net.id) })));
      expect(conflict._tag).toEqual("Conflict");
      expect(conflict.message).toEqual("busy");

      tenant.failNext({ operationId: "get_network" }, { delayMs: 30 });
      const started = Date.now();
      yield* run(Cloud.getNetwork({ id: String(net.id) }));
      expect(Date.now() - started >= 25).toEqual(true);
    }),
  options,
);

it.live(
  "records requests so a test can assert a redeploy made zero writes",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("record");
      const monitor = yield* run(
        Incidents.createMonitor({ url: "https://example.com", monitorType: "status" }),
      );
      const mark = tenant.mark();
      yield* run(Incidents.getMonitor({ id: monitor.id }));
      yield* run(Incidents.listMonitor({}));
      expect(tenant.requests({ since: mark, writes: true })).toEqual([]);
      expect(tenant.requests({ since: mark }).map((r) => r.operationId)).toEqual([
        "get_monitor",
        "list_monitor",
      ]);
      yield* run(Incidents.updateMonitor({ id: monitor.id, paused: true }));
      const writes = tenant.requests({ since: mark, writes: true });
      expect(writes.map((r) => [r.method, r.path, r.operationId, r.resource, r.api])).toEqual([
        ["PATCH", `/api/v3/monitors/${monitor.id}`, "update_monitor", "monitor", "incidents"],
      ]);
      expect(writes[0]!.body).toEqual({ paused: true });
      tenant.reset();
      expect(tenant.requests()).toEqual([]);
      expect(tenant.get("incidents", "monitor", monitor.id)).toBeUndefined();
    }),
  options,
);
