/**
 * ONE live Kafka cluster (`KA1`, one broker), with a `Cloud.KafkaTopic` and a
 * `Cloud.KafkaUser` on it, taken through create, a real TLS connection to the
 * public bootstrap address (and, when `BETTERSTACK_TEST_KAFKA_CLIENT` names a
 * Node script that produces and consumes one message — kept outside the repo
 * so the package needs no Kafka client — a real produce/consume as the
 * user), an unchanged redeploy, in-place updates, lookup, drift and destroy —
 * one phase per invocation, resumable (see `./data.ts` for the guard rails):
 *
 * ```sh
 * for phase in base noop update lookup drift rotate destroy; do
 *   BETTERSTACK_TEST_DATA_PHASE=$phase BETTERSTACK_TEST_CLOUD=1 BETTERSTACK_TEST_CLOUD_BILLABLE=1 \
 *     bun run test:live test/Cloud/live/Kafka.live.test.ts || break
 * done
 * ```
 *
 * The client script gets its settings only through its environment
 * (`KAFKA_BROKERS`, `KAFKA_USER`, `KAFKA_PASSWORD`, `KAFKA_CA`, `KAFKA_TOPIC`,
 * `KAFKA_GROUP`), prints one JSON line and exits 0 on success.
 *
 * Skipped unless live, `BETTERSTACK_TEST_CLOUD_BILLABLE=1` and a phase is set.
 * Never a rescale, never a second broker, never `annual`.
 */
import { spawnSync } from "node:child_process";
import { currentFile, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Core from "@alchemy.run/test/Core";
import * as Drift from "alchemy/Drift";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as BetterStack from "../../../src/index.ts";
import * as Cloud from "../../../src/sdk/services/cloud.ts";
import { enabled, mode, name, providers, sdk } from "../../support/index.ts";
import {
  checkNoStrayInstance,
  type DataContext,
  eventually,
  guardedDeploy,
  instanceInState,
  ledgerFileFor,
  PHASE_TIMEOUT,
  planActions,
  readLedger,
  requestedPhase,
  tlsHandshake,
  watching,
  type DataPhase,
} from "./data.ts";
import { stateSummary } from "./shared.ts";

const phase = requestedPhase();
const active = mode === "live" && enabled.cloudBillable && phase !== undefined;

const options: Core.MakeOptions = { providers: providers() };
const scratch = Core.scratchStack(options, "kafka", currentFile());
const { test } = Test.make({ ...options, state: scratch.state });

const listAll = <A>(stream: Stream.Stream<A, unknown, any>) =>
  sdk(Stream.runCollect(stream) as Effect.Effect<Iterable<A>, unknown, any>).pipe(
    Effect.map((items) => Array.from(items)),
  );

const ctx: DataContext = {
  scratch,
  engine: "kafka",
  instanceType: "BetterStack.Cloud.Kafka",
  instances: listAll(Cloud.listKafka.items({})).pipe(
    Effect.map((all) =>
      all.map((k) => ({ id: String(k.id), name: k.name ?? "", status: k.status ?? "" })),
    ),
    Effect.orDie,
  ),
};

const NAME = name("kafka");
const RENAMED = name("kafka-renamed");
const TOPIC = name("kafka-topic");
const USER = name("kafka-user");
/** A topic outside the user's privileges: producing to it as the user must be refused. */
const DENIED = name("kafka-denied");
const DAY = 24 * 60 * 60 * 1000;

/** The stack: `base`/`noop` deploy the first configuration, later phases the updated one. */
const stack = (updated: boolean, rotateCredentials?: string) =>
  Effect.gen(function* () {
    const rotate = rotateCredentials === undefined ? {} : { rotateCredentials };
    const kafka = yield* BetterStack.Cloud.Kafka("Kafka", {
      ...rotate,
      name: updated ? RENAMED : NAME,
      type: "KA1",
      brokerCount: 1,
      publicAccess: true,
      term: "monthly",
      metadata: updated ? { suite: "l2data", round: "2" } : { suite: "l2data" },
    });
    const topic = yield* BetterStack.Cloud.KafkaTopic("Topic", {
      kafkaId: kafka.id,
      name: TOPIC,
      partitions: updated ? 2 : 1,
      retentionMs: updated ? 2 * DAY : DAY,
    });
    const denied = yield* BetterStack.Cloud.KafkaTopic("Denied", {
      kafkaId: kafka.id,
      name: DENIED,
      partitions: 1,
    });
    const user = yield* BetterStack.Cloud.KafkaUser("User", {
      ...rotate,
      kafkaId: kafka.id,
      username: USER,
      privileges: updated
        ? [
            { topicPattern: TOPIC, permission: "produce_consume" },
            { topicPattern: "l2data.*", permission: "consume" },
          ]
        : [{ topicPattern: TOPIC, permission: "produce_consume" }],
    });
    return { kafka, topic, denied, user };
  });

const getKafka = (id: string) =>
  sdk(Cloud.getKafka({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

const userMetadata = (metadata: Record<string, unknown> | undefined) => {
  const { alchemy: _, ...rest } = metadata ?? {};
  return rest;
};

const printable = (attrs: Record<string, unknown>) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(attrs).map(([k, v]) => [
        k,
        Redacted.isRedacted(v)
          ? "<redacted>"
          : k === "caCertificate"
            ? "<pem>"
            : k === "properties"
              ? Object.keys((v ?? {}) as object)
              : v,
      ]),
    ),
  );

/** A TLS handshake with the public bootstrap address; produce/consume as the user when a client is given. */
const talk = (
  kafka: BetterStack.Cloud.KafkaAttributes,
  user: BetterStack.Cloud.KafkaUserAttributes,
  topic: string,
) =>
  Effect.gen(function* () {
    expect(kafka.publicBootstrapServers).toBeDefined();
    const [host, port] = kafka.publicBootstrapServers!.split(",")[0]!.split(":");
    const hello = yield* eventually(tlsHandshake(host!, Number(port), kafka.caCertificate));
    yield* Effect.logInfo(`[kafka] TLS ${host}:${port}: ${JSON.stringify(hello)}`);
    expect(hello.authorized).toBe(true);
    const script = process.env.BETTERSTACK_TEST_KAFKA_CLIENT;
    if (script === undefined || script === "") {
      yield* Effect.logWarning("[kafka] BETTERSTACK_TEST_KAFKA_CLIENT unset: no produce/consume");
      return;
    }
    expect(user.password).toBeDefined();
    const run = Effect.sync(() =>
      spawnSync("node", [script], {
        encoding: "utf8",
        timeout: 150_000,
        env: {
          PATH: process.env.PATH,
          KAFKA_BROKERS: user.publicBootstrapServers ?? kafka.publicBootstrapServers,
          KAFKA_USER: user.username,
          KAFKA_PASSWORD: Redacted.value(user.password!),
          KAFKA_CA: user.caCertificate ?? kafka.caCertificate,
          KAFKA_TOPIC: topic,
          KAFKA_GROUP: `${USER}-group`,
          KAFKA_DENIED_TOPIC: DENIED,
          ...(kafka.username === undefined || kafka.password === undefined
            ? {}
            : {
                KAFKA_ADMIN_USER: kafka.username,
                KAFKA_ADMIN_PASSWORD: Redacted.value(kafka.password),
              }),
        },
      }),
    );
    // A new user, its ACLs and a new topic reach the brokers some time after the API
    // answered (observed live 2026-12-01: SCRAM authentication refused for ~1 min, then
    // TOPIC_AUTHORIZATION_FAILED on its own topic, then success ~1.5 min after the create).
    const started = Date.now();
    const attempt = Effect.flatMap(run, (outcome) => {
      const line = (outcome.stdout ?? "").trim().split("\n").pop() ?? "";
      return Effect.flatMap(Effect.logInfo(`[kafka] client: exit ${outcome.status} ${line}`), () =>
        outcome.status === 0
          ? Effect.succeed(
              JSON.parse(line) as {
                consumed: boolean;
                denied?: { refused: boolean; type?: string };
                control?: { produced?: number; failed?: boolean; type?: string };
              },
            )
          : Effect.fail(new Error(`kafka client failed: ${line}`)),
      );
    });
    const result = yield* Effect.retry(attempt, {
      schedule: Schedule.spaced("10 seconds"),
      times: 18,
    });
    yield* Effect.logInfo(
      `[kafka] client succeeded ${Math.round((Date.now() - started) / 1000)} s after the first try`,
    );
    expect(result.consumed).toBe(true);
    // The user's privileges cover only its own topic: a produce to another topic is refused
    // by the brokers' ACLs, while the cluster's default user can write to that topic.
    expect(result.denied).toMatchObject({ refused: true, type: "TOPIC_AUTHORIZATION_FAILED" });
    if (kafka.username !== undefined) expect(result.control).toEqual({ produced: 1 });
  });

const checkCluster = (kafka: BetterStack.Cloud.KafkaAttributes, updated: boolean) =>
  Effect.gen(function* () {
    const live = (yield* getKafka(kafka.id))!;
    yield* Effect.logInfo(`[kafka] API: ${JSON.stringify(live)}`);
    yield* Effect.logInfo(`[kafka] attributes: ${printable(kafka as never)}`);
    expect(live.status).toEqual("running");
    expect(live.name).toEqual(updated ? RENAMED : NAME);
    expect(live.type).toEqual("KA1");
    expect(live.brokerCount).toEqual(1);
    expect(live.publicAccess).toEqual(true);
    expect(userMetadata(live.metadata as never)).toEqual(
      updated ? { suite: "l2data", round: "2" } : { suite: "l2data" },
    );
    expect(kafka.name).toEqual(live.name);
    expect(kafka.engineVersion).toEqual(live.engineVersion);
    expect(kafka.bootstrapServers).toEqual(live.endpoint?.bootstrapServers);
    expect(kafka.publicBootstrapServers).toEqual(live.endpoint?.publicBootstrapServers);
    return live;
  });

const checkChildren = (
  deployed: {
    kafka: BetterStack.Cloud.KafkaAttributes;
    topic: BetterStack.Cloud.KafkaTopicAttributes;
    user: BetterStack.Cloud.KafkaUserAttributes;
  },
  updated: boolean,
) =>
  Effect.gen(function* () {
    const { kafka, topic, user } = deployed;
    const liveTopic = yield* sdk(Cloud.getKafkaTopic({ kafkaId: kafka.id, id: topic.id }));
    yield* Effect.logInfo(`[kafka] topic API: ${JSON.stringify(liveTopic)}`);
    expect(liveTopic.name).toEqual(TOPIC);
    expect(liveTopic.partitions).toEqual(updated ? 2 : 1);
    expect(liveTopic.retentionMs).toEqual(updated ? 2 * DAY : DAY);
    expect(topic.partitions).toEqual(liveTopic.partitions);
    const liveUser = yield* sdk(Cloud.getKafkaUser({ kafkaId: kafka.id, id: user.id }));
    yield* Effect.logInfo(
      `[kafka] user API: ${JSON.stringify({ ...liveUser, password: liveUser.password === undefined ? undefined : "<present>" })}`,
    );
    expect(liveUser.username).toEqual(USER);
    expect(liveUser.privileges).toEqual(
      updated
        ? [
            { topicPattern: TOPIC, permission: "produce_consume" },
            { topicPattern: "l2data.*", permission: "consume" },
          ]
        : [{ topicPattern: TOPIC, permission: "produce_consume" }],
    );
    yield* Effect.logInfo(`[kafka] user attributes: ${printable(user as never)}`);
    expect(user.password).toBeDefined();
    expect(user.username).toEqual(USER);
  });

const program = (phase: DataPhase) =>
  Effect.gen(function* () {
    switch (phase) {
      case "base": {
        const row = yield* checkNoStrayInstance(ctx, NAME);
        const observe = ctx.instances.pipe(
          Effect.map((all) => all.find((k) => k.name === NAME)?.status),
        );
        const { result, transitions } = yield* watching(
          "kafka",
          observe,
          guardedDeploy(ctx, phase, stack(false), row === undefined),
        );
        yield* Effect.logInfo(`[kafka] statuses: ${transitions.join(" → ")}`);
        yield* checkCluster(result.deployed.kafka, false);
        yield* checkChildren(result.deployed, false);
        yield* talk(result.deployed.kafka, result.deployed.user, TOPIC);
        return;
      }
      case "noop": {
        const before = yield* instanceInState(ctx);
        expect(before).toBeDefined();
        const live = (yield* getKafka(String(before!.id)))!;
        expect(yield* planActions(ctx, stack(false))).toEqual({
          Kafka: "noop",
          Topic: "noop",
          Denied: "noop",
          User: "noop",
        });
        const { deployed } = yield* guardedDeploy(ctx, phase, stack(false));
        expect((yield* getKafka(deployed.kafka.id))!.updatedAt).toEqual(live.updatedAt);
        return;
      }
      case "update": {
        const { deployed, actions } = yield* guardedDeploy(ctx, phase, stack(true));
        expect(actions).toEqual({
          Kafka: "update",
          Topic: "update",
          Denied: "noop",
          User: "update",
        });
        yield* checkCluster(deployed.kafka, true);
        yield* checkChildren(deployed, true);
        yield* talk(deployed.kafka, deployed.user, TOPIC);
        return;
      }
      case "lookup": {
        const { deployed } = yield* guardedDeploy(ctx, phase, stack(true));
        const { kafka, topic, user } = deployed;
        const provider = yield* Provider.findProvider(BetterStack.Cloud.Kafka);
        const byId = yield* provider.lookup!({ id: kafka.id });
        expect(byId?.name).toEqual(RENAMED);
        expect(byId?.publicBootstrapServers).toEqual(kafka.publicBootstrapServers);
        expect((yield* provider.lookup!({ name: RENAMED }))?.id).toEqual(kafka.id);
        expect(yield* provider.lookup!({ name: name("kafka-absent") })).toBeUndefined();
        expect((yield* provider.list!()).map((k) => k.id)).toContain(kafka.id);
        const topics = yield* Provider.findProvider(BetterStack.Cloud.KafkaTopic);
        expect((yield* topics.lookup!({ kafkaId: kafka.id, id: topic.id }))?.name).toEqual(TOPIC);
        expect((yield* topics.list!()).map((t) => t.id)).toContain(topic.id);
        const users = yield* Provider.findProvider(BetterStack.Cloud.KafkaUser);
        const found = yield* users.lookup!({ kafkaId: kafka.id, id: user.id });
        expect(found?.username).toEqual(USER);
        expect(found?.password).toBeDefined();
        const listed = yield* users.list!();
        expect(listed.map((u) => u.id)).toContain(user.id);
        // The `default` user is never listed (it can't be deleted).
        expect(listed.filter((u) => u.kafkaId === kafka.id).map((u) => u.username)).toEqual([USER]);
        return;
      }
      case "drift": {
        const { deployed } = yield* guardedDeploy(ctx, phase, stack(true));
        const { kafka, topic, user } = deployed;
        // Out of band: the topic's retention and the user's privileges.
        yield* sdk(
          Cloud.updateKafkaTopic({ kafkaId: kafka.id, id: topic.id, retentionMs: 3 * DAY }),
        );
        yield* sdk(
          Cloud.updateKafkaUser({
            kafkaId: kafka.id,
            id: user.id,
            privileges: [{ topicPattern: TOPIC, permission: "consume" }],
          }),
        );
        expect(
          (yield* sdk(Cloud.getKafkaTopic({ kafkaId: kafka.id, id: topic.id }))).retentionMs,
        ).toEqual(3 * DAY);
        expect(yield* planActions(ctx, stack(true))).toEqual({
          Kafka: "noop",
          Topic: "noop",
          Denied: "noop",
          User: "noop",
        });
        const meta = { name: scratch.name, stage: scratch.stage };
        const detected = yield* Drift.detect(meta).pipe(Effect.provide(scratch.state));
        yield* Effect.logInfo(
          `[kafka] drift detect: ${JSON.stringify(Object.values(detected.resources).map((r) => [r.fqn, r.action, r.reason]))}`,
        );
        expect(detected.resources.Topic?.action).toEqual("drifted");
        expect(detected.resources.User?.action).toEqual("drifted");
        const repaired = yield* Drift.repair(meta).pipe(Effect.provide(scratch.state));
        expect(repaired.resources.Topic?.action).toEqual("repaired");
        expect(repaired.resources.User?.action).toEqual("repaired");
        yield* checkChildren(deployed, true);
        // After the repair the children agree with the API. The cluster itself reads as
        // drifted on every check: an idle cluster's `updatedAt`, `brokers[].lastSeenAt` and
        // `brokers[].diskUsedBytes` move every ~30 s (broker heartbeat, observed live).
        const again = yield* Drift.detect(meta).pipe(Effect.provide(scratch.state));
        yield* Effect.logInfo(
          `[kafka] drift after repair: ${JSON.stringify(Object.values(again.resources).map((r) => [r.fqn, r.action]))}`,
        );
        expect([again.resources.Topic?.action, again.resources.User?.action]).toEqual([
          "unchanged",
          "unchanged",
        ]);
        return;
      }
      case "rotate": {
        const row = yield* instanceInState(ctx);
        const reveal = (v: unknown) => (Redacted.isRedacted(v) ? Redacted.value(v) : v);
        const id = String(row!.id);
        const users = yield* sdk(Cloud.listKafkaUser({ kafkaId: id }));
        const mine = users.data?.find((u) => u.username === USER);
        const beforeUser = yield* sdk(
          Cloud.credentialsKafkaUser({ kafkaId: id, id: String(mine!.id) }),
        );
        const beforeDefault = yield* sdk(Cloud.credentialsKafka({ id }));
        const { deployed, actions } = yield* guardedDeploy(ctx, phase, stack(true, "r1"));
        yield* Effect.logInfo(`[kafka] rotate actions: ${JSON.stringify(actions)}`);
        if (actions.User === "update") {
          expect(reveal(deployed.user.password)).not.toEqual(reveal(beforeUser.password));
        }
        if (actions.Kafka === "update") {
          expect(reveal(deployed.kafka.password)).not.toEqual(reveal(beforeDefault.password));
        }
        // The attributes hold what the credentials endpoints now answer.
        const nowUser = yield* sdk(
          Cloud.credentialsKafkaUser({ kafkaId: id, id: deployed.user.id }),
        );
        const nowDefault = yield* sdk(Cloud.credentialsKafka({ id }));
        expect(reveal(deployed.user.password)).toEqual(reveal(nowUser.password));
        expect(reveal(deployed.kafka.password)).toEqual(reveal(nowDefault.password));
        // Produce and consume with the user's new password.
        yield* talk(deployed.kafka, deployed.user, TOPIC);
        expect(yield* planActions(ctx, stack(true, "r1"))).toEqual({
          Kafka: "noop",
          Topic: "noop",
          Denied: "noop",
          User: "noop",
        });
        return;
      }
      case "destroy": {
        const row = yield* instanceInState(ctx);
        const id = row === undefined ? undefined : String(row.id);
        const started = Date.now();
        yield* scratch.destroy();
        yield* Effect.logInfo(
          `[kafka] destroyed in ${Math.round((Date.now() - started) / 1000)} s`,
        );
        if (id !== undefined) {
          const gone = yield* getKafka(id);
          yield* Effect.logInfo(`[kafka] after destroy: ${JSON.stringify(gone ?? null)}`);
          expect(gone === undefined || gone.status === "destroyed").toBe(true);
        }
        expect(yield* stateSummary(scratch)).toEqual([]);
        const named = (yield* ctx.instances).filter(
          (k) => k.name.startsWith(name("kafka")) && k.status !== "destroyed",
        );
        expect(named).toEqual([]);
        return;
      }
      case "status": {
        console.log(
          JSON.stringify(
            {
              stack: scratch.name,
              stage: scratch.stage,
              ledger: readLedger(ledgerFileFor(ctx.engine, scratch.stage)),
              state: yield* stateSummary(scratch),
              account: yield* ctx.instances,
            },
            null,
            2,
          ),
        );
        return;
      }
    }
  });

test.skipIf(!active)(
  `kafka phase: ${phase ?? "(BETTERSTACK_TEST_DATA_PHASE unset)"}`,
  Core.withProviders(program(phase ?? "status"), options, scratch.name),
  { tags: ["provider:betterstack:cloud", "live"], timeout: PHASE_TIMEOUT[phase ?? "status"] },
);
