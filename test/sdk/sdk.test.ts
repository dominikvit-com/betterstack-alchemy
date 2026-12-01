/**
 * The Better Stack SDK against a local stub: envelope decoding, camelCase
 * mapping both ways, pagination, typed errors, retries, team selection,
 * secrets and the Cloud availability zone. Offline, no credentials.
 */
import { expect, it } from "@alchemy.run/test";
import { isTransientError } from "@distilled.cloud/core/category";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { fromApiToken } from "../../src/sdk/credentials.ts";
import { errorEnvelope } from "../../src/sdk/protocol.ts";
import * as Retry from "../../src/sdk/retry.ts";
import * as Account from "../../src/sdk/services/account.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { json, resource, sdkLayer, stub, type Recorded } from "./stub.ts";

const options = { tags: ["unit", "sdk"], timeout: 30_000 };

/** The failure of an effect, or fail the test when it succeeded. */
const failureOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.exit(effect), (exit) =>
    Exit.isFailure(exit)
      ? Effect.succeed(exit.cause.reasons.flatMap((r) => (r._tag === "Fail" ? [r.error] : [])))
      : Effect.die(new Error(`expected a failure, got ${JSON.stringify(exit.value)}`)),
  );

// ---------------------------------------------------------------------------
// CRUD + envelope + camelCase
// ---------------------------------------------------------------------------

it.live(
  "creates, reads, updates and deletes a monitor through the envelope",
  () =>
    Effect.gen(function* () {
      const monitors = new Map<string, Record<string, unknown>>();
      let nextId = 100;
      const { url, requests } = yield* stub((req) => {
        const match = /^\/api\/v3\/monitors(?:\/(\w+))?$/.exec(req.path);
        if (!match) return undefined;
        const id = match[1];
        if (req.method === "POST" && id === undefined) {
          const created = String(nextId++);
          const { auth_password: _secret, ...attributes } = req.body as Record<string, unknown>;
          monitors.set(created, {
            ...attributes,
            paused: false,
            created_at: "2026-12-01T00:00:00Z",
          });
          return json(201, { data: resource("monitor", created, monitors.get(created)!) });
        }
        const existing = id === undefined ? undefined : monitors.get(id);
        if (existing === undefined) {
          return json(404, { errors: "Resource with provided ID was not found" });
        }
        if (req.method === "GET") return json(200, { data: resource("monitor", id!, existing) });
        if (req.method === "PATCH") {
          Object.assign(existing, req.body);
          return json(200, { data: resource("monitor", id!, existing) });
        }
        if (req.method === "DELETE") {
          monitors.delete(id!);
          return new Response(null, { status: 204 });
        }
        return undefined;
      });

      const program = Effect.gen(function* () {
        const created = yield* Incidents.createMonitor({
          url: "https://example.com/health",
          monitorType: "status",
          pronounceableName: "Example health",
          checkFrequency: 60,
          requestHeaders: [{ name: "X-Probe", value: "1" }],
          authPassword: Redacted.make("hunter2"),
        });
        // Header values are secrets: they come back Redacted.
        const [header] = created.requestHeaders ?? [];
        expect(Redacted.isRedacted(header?.value)).toEqual(true);
        expect(Redacted.value(header?.value as Redacted.Redacted<string>)).toEqual("1");
        // Flat `{ id, ...attributes }`, camelCase, no envelope left over.
        expect({ ...created, requestHeaders: undefined }).toEqual({
          id: "100",
          url: "https://example.com/health",
          monitorType: "status",
          pronounceableName: "Example health",
          checkFrequency: 60,
          requestHeaders: undefined,
          paused: false,
          createdAt: "2026-12-01T00:00:00Z",
        });

        const fetched = yield* Incidents.getMonitor({ id: created.id });
        expect(fetched.id).toEqual("100");
        expect(fetched.pronounceableName).toEqual("Example health");
        expect(fetched.checkFrequency).toEqual(60);

        const updated = yield* Incidents.updateMonitor({
          id: created.id,
          paused: true,
          checkFrequency: 120,
        });
        expect(updated.paused).toEqual(true);
        expect(updated.checkFrequency).toEqual(120);

        yield* Incidents.deleteMonitor({ id: created.id });
        const [gone] = yield* failureOf(Incidents.getMonitor({ id: created.id }));
        expect((gone as { _tag: string })._tag).toEqual("NotFound");
      });
      yield* program.pipe(Effect.provide(sdkLayer(url)));

      // The wire: flat snake_case JSON at the body root, bearer auth, the secret unwrapped.
      const [create, get, update, del] = requests as [Recorded, Recorded, Recorded, Recorded];
      expect(create.method).toEqual("POST");
      expect(create.path).toEqual("/api/v3/monitors");
      expect(create.headers.authorization).toEqual("Bearer test-token");
      expect(create.body).toEqual({
        url: "https://example.com/health",
        monitor_type: "status",
        pronounceable_name: "Example health",
        check_frequency: 60,
        request_headers: [{ name: "X-Probe", value: "1" }],
        auth_password: "hunter2",
      });
      expect(get.method).toEqual("GET");
      expect(get.path).toEqual("/api/v3/monitors/100");
      expect(update.method).toEqual("PATCH");
      expect(update.path).toEqual("/api/v3/monitors/100");
      expect(update.body).toEqual({ paused: true, check_frequency: 120 });
      expect(del.method).toEqual("DELETE");
      expect(del.path).toEqual("/api/v3/monitors/100");
      expect(requests.length).toEqual(5);
    }),
  options,
);

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

it.live(
  "follows pagination.next across three pages",
  () =>
    Effect.gen(function* () {
      const all = ["1", "2", "3", "4", "5"];
      const { url, requests } = yield* stub((req) => {
        if (req.method !== "GET" || req.path !== "/api/v3/monitors") return undefined;
        const page = Number(req.query.page ?? "1");
        const perPage = Number(req.query.per_page ?? "50");
        const ids = all.slice((page - 1) * perPage, page * perPage);
        const last = Math.ceil(all.length / perPage);
        const link = (p: number) =>
          `https://uptime.betterstack.com/api/v3/monitors?page=${p}&per_page=${perPage}`;
        return json(200, {
          data: ids.map((id) =>
            resource("monitor", id, { pronounceable_name: `Monitor ${id}`, check_frequency: 30 }),
          ),
          pagination: {
            first: link(1),
            last: link(last),
            prev: page > 1 ? link(page - 1) : null,
            next: page < last ? link(page + 1) : null,
          },
        });
      });

      const items = yield* Incidents.listMonitor
        .items({ perPage: 2 })
        .pipe(Stream.runCollect, Effect.provide(sdkLayer(url)));
      const monitors = Array.from(items);
      expect(monitors.map((m) => m.id)).toEqual(all);
      expect(monitors[4]).toEqual({ id: "5", pronounceableName: "Monitor 5", checkFrequency: 30 });
      expect(requests.map((r) => r.query)).toEqual([
        { per_page: "2" },
        { per_page: "2", page: "2" },
        { per_page: "2", page: "3" },
      ]);

      // One page through a plain call keeps the wrapper: flat items + pagination.
      const first = yield* Incidents.listMonitor({ perPage: 2 }).pipe(
        Effect.provide(sdkLayer(url)),
      );
      expect(first.data.map((m) => m.id)).toEqual(["1", "2"]);
      expect(first.pagination?.next).toEqual(
        "https://uptime.betterstack.com/api/v3/monitors?page=2&per_page=2",
      );
    }),
  options,
);

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

it.live(
  "maps failures to typed errors with the API's message and details",
  () =>
    Effect.gen(function* () {
      const { url } = yield* stub((req) => {
        if (req.path === "/api/v3/monitors/404") {
          return json(404, { errors: "Resource with provided ID was not found" });
        }
        if (req.path === "/api/v3/monitors" && req.method === "POST") {
          return json(422, {
            errors: { url: ["is invalid"], base: ["Check frequency is too low"] },
            invalid_attributes: ["url"],
            required_attributes: ["monitor_type"],
          });
        }
        if (req.path === "/api/v3/monitors/401") {
          return json(401, { errors: "Invalid Team API token." });
        }
        return undefined;
      });
      const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
        failureOf(effect.pipe(Effect.provide(sdkLayer(url)), Retry.none));

      const [notFound] = (yield* run(Incidents.getMonitor({ id: "404" }))) as any[];
      expect(notFound._tag).toEqual("NotFound");
      expect(notFound.message).toEqual("Resource with provided ID was not found");

      const [invalid] = (yield* run(
        Incidents.createMonitor({ url: "nope", monitorType: "status" }),
      )) as any[];
      expect(invalid._tag).toEqual("UnprocessableEntity");
      expect(invalid.message).toEqual("url: is invalid; Check frequency is too low");
      // The status, not core's 0 for a body without a numeric code.
      expect(invalid.code).toEqual(422);
      // The documented error body, camelCased.
      expect(invalid.body.invalidAttributes).toEqual(["url"]);
      expect(invalid.body.requiredAttributes).toEqual(["monitor_type"]);
      expect(invalid.body.errors).toEqual({
        url: ["is invalid"],
        base: ["Check frequency is too low"],
      });

      const [unauthorized] = (yield* run(Incidents.getMonitor({ id: "401" }))) as any[];
      expect(unauthorized._tag).toEqual("Unauthorized");
      expect(unauthorized.message).toEqual("Invalid Team API token.");
    }),
  options,
);

it.live(
  "retries a 429 under a retry policy, and not without one",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      const { url } = yield* stub((req) => {
        if (req.path !== "/api/v3/monitors/7") return undefined;
        calls++;
        return calls % 2 === 1
          ? json(429, { errors: "Too many requests" }, { "retry-after": "0" })
          : json(200, { data: resource("monitor", "7", { pronounceable_name: "Seven" }) });
      });

      const retried = yield* Incidents.getMonitor({ id: "7" }).pipe(
        Retry.policy({
          while: (error) => (error as { _tag?: string })._tag === "TooManyRequests",
          schedule: Schedule.recurs(3),
        }),
        Effect.provide(sdkLayer(url)),
      );
      expect(retried).toEqual({ id: "7", pronounceableName: "Seven" });
      expect(calls).toEqual(2);

      const [throttled] = (yield* failureOf(
        Incidents.getMonitor({ id: "7" }).pipe(Retry.none, Effect.provide(sdkLayer(url))),
      )) as any[];
      expect(throttled._tag).toEqual("TooManyRequests");
      expect(calls).toEqual(3);
    }),
  options,
);

// ---------------------------------------------------------------------------
// Team selection
// ---------------------------------------------------------------------------

it.live(
  "sends the credentials' team as team_id unless the call names one",
  () =>
    Effect.gen(function* () {
      const { url, requests } = yield* stub((req) =>
        req.path === "/api/v3/monitors/1"
          ? json(200, { data: resource("monitor", "1", {}) })
          : undefined,
      );

      yield* Incidents.getMonitor({ id: "1" }).pipe(
        Effect.provide(sdkLayer(url, { teamId: "t123" })),
      );
      yield* Incidents.getMonitor({ id: "1", teamId: "t999" }).pipe(
        Effect.provide(sdkLayer(url, { teamId: "t123" })),
      );
      yield* Incidents.getMonitor({ id: "1" }).pipe(Effect.provide(sdkLayer(url)));

      expect(requests.map((r) => r.query)).toEqual([{ team_id: "t123" }, { team_id: "t999" }, {}]);
    }),
  options,
);

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

it.live(
  "returns secrets as Redacted values that never print",
  () =>
    Effect.gen(function* () {
      const { url } = yield* stub((req) =>
        req.path === "/api/v4/sources/42"
          ? json(200, {
              data: resource("source", "42", {
                name: "app logs",
                platform: "http",
                token: "super-secret-ingest-token",
              }),
            })
          : undefined,
      );

      const source = yield* Telemetry.getSource({ id: "42" }).pipe(Effect.provide(sdkLayer(url)));
      expect(source.id).toEqual("42");
      expect(source.name).toEqual("app logs");
      expect(Redacted.isRedacted(source.token)).toEqual(true);
      expect(Redacted.value(source.token as Redacted.Redacted<string>)).toEqual(
        "super-secret-ingest-token",
      );
      expect(JSON.stringify(source).includes("super-secret-ingest-token")).toEqual(false);
      expect(String(source.token).includes("super-secret-ingest-token")).toEqual(false);
      expect(String(source).includes("super-secret-ingest-token")).toEqual(false);
    }),
  options,
);

// ---------------------------------------------------------------------------
// Cloud: the availability zone picks the host
// ---------------------------------------------------------------------------

it.live(
  "sends a Cloud call to its availability zone's host",
  () =>
    Effect.gen(function* () {
      const { url, requests } = yield* stub((req) =>
        req.path.endsWith("/v1/servers/s-1")
          ? json(200, { id: "s-1", name: "web", server_type: "c1" })
          : undefined,
      );
      // The template's placeholder sits in the path here, so one local
      // server stands in for every zone's host.
      const layer = (availabilityZone?: string) =>
        Layer.mergeAll(
          FetchHttpClient.layer,
          fromApiToken({
            apiToken: Redacted.make("test-token"),
            endpoints: { cloud: `${url}/{availability_zone}` },
            availabilityZone,
          }),
        );

      // The call's zone wins over the credentials' default.
      const server = yield* Cloud.getServer({ id: "s-1", availabilityZone: "fsn1" }).pipe(
        Effect.provide(layer("us-west-2a")),
      );
      expect(server.id).toEqual("s-1");
      expect(server.serverType).toEqual("c1");
      // The credentials' default when the call names none.
      yield* Cloud.getServer({ id: "s-1" }).pipe(Effect.provide(layer("us-west-2a")));
      // The zone picks the host and is never sent as a parameter.
      expect(requests.map((r) => [r.path, r.query])).toEqual([
        ["/fsn1/v1/servers/s-1", {}],
        ["/us-west-2a/v1/servers/s-1", {}],
      ]);

      const [missing] = (yield* failureOf(
        Cloud.getServer({ id: "s-1" }).pipe(Effect.provide(layer())),
      )) as any[];
      expect(missing._tag).toEqual("InvalidInput");
      const [hostile] = (yield* failureOf(
        Cloud.getServer({ id: "s-1", availabilityZone: "evil.example.com/" }).pipe(
          Effect.provide(layer()),
        ),
      )) as any[];
      expect(hostile._tag).toEqual("InvalidInput");
      expect(requests.length).toEqual(2);
    }),
  options,
);

it("reads every API's error body shape", () => {
  expect(errorEnvelope({ errors: "Not found" })).toEqual({ code: undefined, message: "Not found" });
  expect(errorEnvelope({ errors: ["a", "b"] })).toEqual({ code: undefined, message: "a; b" });
  expect(errorEnvelope({ errors: { name: ["is taken"], base: ["Plan limit"] } })).toEqual({
    code: undefined,
    message: "name: is taken; Plan limit",
  });
  // Cloud.
  expect(
    errorEnvelope({ error: { message: "Reservation in use", code: "reservation_in_use" } }),
  ).toEqual({ code: "reservation_in_use", message: "Reservation in use" });
  expect(errorEnvelope("<html>")).toEqual(undefined);
});

// ---------------------------------------------------------------------------
// Pagination styles of the manual specs
// ---------------------------------------------------------------------------

/** A Cloud list endpoint over `count` SSH keys: `page` / `per_page` (capped at 1000), `meta.total`. */
const cloudList = (count: number, requests: Recorded[]) => (req: Recorded) => {
  if (req.path !== "/us-west-2a/v1/ssh-keys") return undefined;
  requests.push(req);
  const page = Number(req.query.page ?? "1");
  const perPage = Math.min(Number(req.query.per_page ?? "25"), 1000);
  const start = (page - 1) * perPage;
  const ids = Array.from({ length: Math.max(0, Math.min(perPage, count - start)) }, (_, i) =>
    String(start + i + 1),
  );
  return json(200, {
    data: ids.map((id) => ({ slug: `key-${id}`, public_key: `ssh-ed25519 AAAA${id}` })),
    meta: { total: count, page, per_page: perPage },
  });
};

const cloudLayer = (url: string) =>
  Layer.mergeAll(
    FetchHttpClient.layer,
    fromApiToken({
      apiToken: Redacted.make("test-token"),
      endpoints: { cloud: `${url}/{availability_zone}` },
      availabilityZone: "us-west-2a",
    }),
  );

it.live(
  "pages a Cloud list by page number up to meta.total",
  () =>
    Effect.gen(function* () {
      const big: Recorded[] = [];
      const { url } = yield* stub(cloudList(2500, big));
      // Asks for 5000 a page; the server caps it at 1000, so the short pages
      // before the end must not stop the walk -- the total decides.
      const keys = yield* Cloud.listSshKey
        .items({ perPage: 5000 })
        .pipe(Stream.runCollect, Effect.provide(cloudLayer(url)));
      expect(keys.length).toEqual(2500);
      expect(new Set(Array.from(keys, (k) => k.slug)).size).toEqual(2500);
      expect(big.map((r) => r.query.page)).toEqual(["1", "2", "3"]);

      // The server's default page size: 2500 / 25 = 100 requests, no extra one.
      big.length = 0;
      const all = yield* Cloud.listSshKey
        .pages({})
        .pipe(Stream.runCollect, Effect.provide(cloudLayer(url)));
      expect(all.length).toEqual(100);
      expect(big.length).toEqual(100);

      const empty: Recorded[] = [];
      const { url: emptyUrl } = yield* stub(cloudList(0, empty));
      const none = yield* Cloud.listSshKey
        .items({})
        .pipe(Stream.runCollect, Effect.provide(cloudLayer(emptyUrl)));
      expect(none.length).toEqual(0);
      expect(empty.length).toEqual(1);

      // An exact multiple of the page size stops at the total, not on an empty page.
      const exact: Recorded[] = [];
      const { url: exactUrl } = yield* stub(cloudList(20, exact));
      const twenty = yield* Cloud.listSshKey
        .items({ perPage: 10 })
        .pipe(Stream.runCollect, Effect.provide(cloudLayer(exactUrl)));
      expect(twenty.length).toEqual(20);
      expect(exact.length).toEqual(2);
    }),
  options,
);

it.live(
  "pages an Account list by its pagination.next URL",
  () =>
    Effect.gen(function* () {
      const teams = Array.from({ length: 7 }, (_, i) => String(i + 1));
      let base = "";
      const { url, requests } = yield* stub((req) => {
        if (req.path !== "/api/v3/teams") return undefined;
        const page = Number(req.query.page ?? "1");
        const perPage = Number(req.query.per_page ?? "3");
        const ids = teams.slice((page - 1) * perPage, page * perPage);
        const last = Math.ceil(teams.length / perPage);
        return json(200, {
          data: ids.map((id) => resource("team", id, { name: `Team ${id}` })),
          pagination: {
            next: page < last ? `${base}/api/v3/teams?page=${page + 1}&per_page=${perPage}` : null,
          },
        });
      });
      base = url;
      const items = yield* Account.listTeam
        .items({ perPage: 3 })
        .pipe(Stream.runCollect, Effect.provide(sdkLayer(url)));
      expect(Array.from(items, (t) => t.id)).toEqual(teams);
      expect(Array.from(items, (t) => t.name)[6]).toEqual("Team 7");
      expect(requests.map((r) => r.query.page)).toEqual([undefined, "2", "3"]);
    }),
  options,
);

// ---------------------------------------------------------------------------
// Typed Cloud error codes
// ---------------------------------------------------------------------------

it.live(
  "types Cloud failures by their error.code, and retries the retryable ones",
  () =>
    Effect.gen(function* () {
      const cloudError = (status: number, code: string, message: string) =>
        json(status, { error: { code, message, details: { hint: "from the stub" } } });
      let deletes = 0;
      const { url } = yield* stub((req) => {
        if (req.path === "/us-west-2a/v1/reserved-ips/r-1" && req.method === "DELETE") {
          deletes++;
          // In use for the first two attempts, released on the third.
          return deletes < 3
            ? cloudError(409, "reservation_in_use", "The reservation is still in use")
            : new Response(null, { status: 204 });
        }
        // Codes are typed on the operations whose reference pages list them.
        if (req.path === "/us-west-2a/v1/firewalls/f-1/attach")
          return cloudError(409, "firewall_limit_reached", "A server allows one firewall");
        if (req.path === "/us-west-2a/v1/networks/n-1/attach")
          return cloudError(409, "network_limit_reached", "Too many networks");
        if (req.path === "/us-west-2a/v1/servers" && req.method === "POST")
          return cloudError(422, "type_deprecated", "AM0 is deprecated, use AM1");
        const byId: Record<string, Response> = {
          // A code get_server's page doesn't list stays the status class.
          limit: cloudError(409, "firewall_limit_reached", "A server allows one firewall"),
          conflict: cloudError(409, "name_taken", "The name is taken"),
          missing: json(404, { error: "Not Found", status: 404 }),
        };
        const id = req.path.replace("/us-west-2a/v1/servers/", "");
        return byId[id];
      });
      const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
        Effect.map(
          failureOf(effect.pipe(Retry.none, Effect.provide(cloudLayer(url)))),
          ([e]) => e as { _tag: string; message: string },
        );
      const tagOf = (id: string) =>
        Effect.map(
          failureOf(Cloud.getServer({ id }).pipe(Retry.none, Effect.provide(cloudLayer(url)))),
          ([e]) => e as { _tag: string; message: string },
        );

      const limit = yield* run(Cloud.attachFirewall({ id: "f-1", serverId: "s-1" }));
      expect(limit._tag).toEqual("FirewallLimitReached");
      expect(limit.message).toEqual("A server allows one firewall");
      // The `*_limit_reached` fallback on an attach whose page names no specific limit code.
      expect((yield* run(Cloud.attachNetwork({ id: "n-1", serverId: "s-1" })))._tag).toEqual(
        "LimitReached",
      );
      expect((yield* tagOf("limit"))._tag).toEqual("Conflict");
      expect((yield* tagOf("conflict"))._tag).toEqual("Conflict");
      const deprecated = yield* run(
        Cloud.createServer({
          name: "s",
          serverType: "AM0",
          image: "ubuntu-26-04",
          sshKeys: ["k"],
        } as Cloud.CreateServerRequest),
      );
      expect(deprecated._tag).toEqual("TypeDeprecated");
      expect((yield* tagOf("missing"))._tag).toEqual("NotFound");

      // `reservation_in_use` is retryable: no retry -> the typed failure ...
      const [inUse] = (yield* failureOf(
        Cloud.deleteReservedIp({ id: "r-1" }).pipe(Retry.none, Effect.provide(cloudLayer(url))),
      )) as any[];
      expect(inUse._tag).toEqual("ReservationInUse");
      expect(inUse.message).toEqual("The reservation is still in use");
      expect(inUse.body.error.details).toEqual({ hint: "from the stub" });
      expect(deletes).toEqual(1);
      // ... and a transient-error policy retries it to success.
      yield* Cloud.deleteReservedIp({ id: "r-1" }).pipe(
        Retry.policy({ while: isTransientError, schedule: Schedule.recurs(2) }),
        Effect.provide(cloudLayer(url)),
      );
      expect(deletes).toEqual(3);
    }),
  options,
);

it.live(
  "reads a list filtered to one match that answers a single resource",
  () =>
    Effect.gen(function* () {
      const { url, requests } = yield* stub((req) => {
        if (req.path !== "/api/v3/team-members") return undefined;
        // `?email=` answers ONE document, not a list.
        return req.query.email !== undefined
          ? json(200, {
              data: resource("team_member", "u42", { email: req.query.email, first_name: "Ada" }),
            })
          : json(200, {
              data: [resource("team_member", "u1", { email: "a@example.com" })],
              pagination: { next: null },
            });
      });
      const one = yield* Account.listTeamMember({ email: "ada@example.com" }).pipe(
        Effect.provide(sdkLayer(url)),
      );
      expect(one.data).toEqual([{ id: "u42", email: "ada@example.com", firstName: "Ada" }]);
      const all = yield* Account.listTeamMember({}).pipe(Effect.provide(sdkLayer(url)));
      expect(all.data.map((m) => m.id)).toEqual(["u1"]);
      expect(requests[0]!.query.email).toEqual("ada@example.com");
    }),
  options,
);

it.live(
  "a 402 payment_required is a typed PaymentRequired carrying the first-payment link, nothing else",
  () =>
    Effect.gen(function* () {
      const answers = [
        { message: "Open this link to pay", first_purchase: "https://betterstack.com/pay/abc" },
        {
          message: "Open this link to pay",
          first_purchase: { url: "https://betterstack.com/pay/def" },
        },
        // An unknown shape: never dumped into the message.
        { message: "Open this link to pay", first_purchase: { session: "secret-session-xyz" } },
      ];
      const messages: string[] = [];
      for (const error of answers) {
        const { url } = yield* stub(() =>
          json(402, { error: { code: "payment_required", ...error } }),
        );
        const [failure] = (yield* failureOf(
          Cloud.createSshKey({ slug: "k", publicKey: "ssh-ed25519 AAAA" }).pipe(
            Retry.none,
            Effect.provide(cloudLayer(url)),
          ),
        )) as any[];
        expect(failure._tag).toEqual("PaymentRequired");
        messages.push(String(failure.message));
      }
      expect(messages[0]).toEqual("Open this link to pay https://betterstack.com/pay/abc");
      expect(messages[1]).toEqual("Open this link to pay https://betterstack.com/pay/def");
      expect(messages[2]).toEqual("Open this link to pay");
    }),
  options,
);
