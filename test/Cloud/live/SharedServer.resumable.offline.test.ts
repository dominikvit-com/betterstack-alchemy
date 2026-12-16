/**
 * The resumable live suite's mechanics, offline: the SAME `runPhase` /
 * `phaseProgram` the coordinator runs live, against the mock with a fake SSH
 * transport, on a durable scratch stack built exactly like the live one
 * (`Core.scratchStack` + `Core.withProviders`, no `ensuring(destroy)`).
 *
 * Real here: the plan guards, the JSON hand-off, the base guards (account
 * census, facts vs state, tombstone), the no-destroy-on-failure behaviour,
 * idempotent re-runs (zero API writes, zero SSH), every SDK/attribute
 * assertion of every phase, destroy + census. Not exercised (live only):
 * the checks over real SSH and HTTP (`probe: undefined`).
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentFile, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Core from "@alchemy.run/test/Core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as BetterStack from "../../../src/index.ts";
import { WaitBudgets } from "../../../src/internal/budget.ts";
import * as Cloud from "../../../src/sdk/services/cloud.ts";
import { forFile, mode } from "../../support/index.ts";
import {
  factsFileFor,
  GuardRefused,
  MissingFacts,
  phaseProgram,
  readFacts,
  siteDirFor,
  tombstoneFileFor,
  type PhaseContext,
  type ResumablePhase,
  type SharedFacts,
} from "./shared.ts";

const here = forFile(import.meta.path);

/** Every SSH connection a Service deploy opened (the fake transport answers like a healthy box). */
let connects = 0;
const fakeConnect: BetterStack.Cloud.SshConnect = () =>
  Effect.sync(() => {
    connects += 1;
    return {
      exec: () => Effect.succeed({ stdout: "", stderr: "", code: 0 }),
      scp: () => Effect.void,
      close: Effect.void,
    };
  });

const options: Core.MakeOptions = {
  providers: here.providers().pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(WaitBudgets, {
          "*": { timeout: "10 seconds", interval: "5 millis" },
          "BetterStack.Cloud.Server:ssh": { timeout: "300 millis", interval: "5 millis" },
          "BetterStack.Cloud.Service:ssh": { timeout: "100 millis", interval: "5 millis" },
          "BetterStack.Cloud.Service:health": { timeout: "2 seconds", interval: "1 second" },
          "BetterStack.Cloud.Service:device": { timeout: "200 millis", interval: "10 millis" },
        }),
        Layer.succeed(BetterStack.Cloud.SshReadiness, () => Effect.void),
        Layer.succeed(BetterStack.Cloud.SshConnector, fakeConnect),
      ),
    ),
  ),
};
// Built like the live suite's: durable, file-namespaced, a fixed name.
const scratch = Core.scratchStack(options, "shared-server", currentFile());
const { test } = Test.make({ ...options, state: scratch.state });

/** The mock gives servers no public address: give every new one an IPv4 and IPv6 while `effect` runs. */
const withAddresses = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(
    effect,
    Effect.sync(() => {
      for (const server of here.mock.all("cloud", "server")) {
        const ips = server.attributes.ip_addresses as Array<unknown> | undefined;
        if (server.deleted || (ips !== undefined && ips.length > 0)) continue;
        const n = (Number(server.id) % 250) + 1;
        here.mock.update("cloud", "server", server.id, {
          ip_addresses: [
            { id: `v4-${server.id}`, ip: `203.0.113.${n}`, type: "ipv4", reserved_ip: false },
            { id: `v6-${server.id}`, ip: `2001:db8::${n}`, type: "ipv6", reserved_ip: false },
          ],
        });
      }
    }).pipe(Effect.repeat(Schedule.spaced("1 millis")), Effect.andThen(Effect.never)),
  );

const writes = () => here.mock.requests().filter((r) => r.method !== "GET").length;
const creates = (operationId: string) =>
  here.mock.requests().filter((r) => r.operationId === operationId).length;
const liveServers = () =>
  here.mock
    .all("cloud", "server")
    .filter(
      (s) =>
        !s.deleted && s.attributes.status !== "destroyed" && s.attributes.status !== "terminated",
    );

test.skipIf(mode !== "offline")(
  "resumable shared-server phases: guards, hand-off, no destroy on failure, idempotent re-runs, destroy + census",
  Effect.gen(function* () {
    const dir = mkdtempSync(join(tmpdir(), "alchemy-shared-live-"));
    const factsFile = factsFileFor(scratch.stage, dir);
    let failAfterDeploy = false;
    let serverOverrides: Partial<BetterStack.Cloud.ServerProps> | undefined;
    const reports: Array<string> = [];
    const ctx: PhaseContext = {
      scratch,
      sdk: here.sdk,
      probe: undefined,
      factsFile,
      siteDir: () => siteDirFor(`offline-${scratch.stage}`),
      aroundDeploy: withAddresses,
      get failAfterDeploy() {
        return failAfterDeploy;
      },
      get serverOverrides() {
        return serverOverrides;
      },
      report: (text) => reports.push(text),
    };
    const phase = (name: ResumablePhase) => phaseProgram(name, ctx, options);

    // A clean slate: leftovers of an earlier run of this file (durable state on disk).
    yield* scratch.destroy().pipe(Effect.ignore);

    // ---- status on nothing ------------------------------------------------
    const empty = yield* phase("status");
    expect(empty).toMatchObject({ rows: [], account: { servers: [] } });
    expect(reports.at(-1)).toContain('"state": []');

    // ---- a later phase before base: a clear error, nothing touched ---------
    const beforeEarly = writes();
    const early = yield* Effect.flip(phase("changed"));
    expect(early).toBeInstanceOf(MissingFacts);
    expect((early as Error).message).toContain("Run BETTERSTACK_TEST_SERVER_PHASE=base first");
    expect(writes()).toEqual(beforeEarly);

    // ---- a server create the API refuses (PaymentRequired, live 2026-12-01) ----
    // The engine persists a Server row without an id; it is not "the server", so the retry
    // of base is NOT refused as a second creation (finding Y18.d).
    here.mock.failNext(
      { operationId: "create_server" },
      {
        status: 402,
        body: {
          error: {
            code: "payment_required",
            message: "Open this link to pay.",
            first_purchase: "https://pay.example/1",
          },
        },
      },
    );
    const unpaid = yield* Effect.flip(phase("base"));
    expect(JSON.stringify(unpaid)).toContain("PaymentRequired");
    const afterRefusal = yield* phase("status");
    const refusedRow = afterRefusal.rows!.find((r) => r.fqn === "Server");
    expect(refusedRow).toBeDefined();
    expect(refusedRow!.id ?? undefined).toBeUndefined();
    expect(liveServers()).toEqual([]);

    // ---- base refuses while the account holds a server its state doesn't ----
    const foreign = yield* here.sdk(
      Cloud.createServer({
        teamId: "t1",
        name: "someone-else",
        serverType: "AM1",
        image: "ubuntu-26-04",
        sshKeys: ["someone-else"],
      }),
    );
    const createsBefore = creates("create_server");
    const networksBefore = creates("create_network");
    const refused = yield* Effect.flip(phase("base"));
    expect(refused).toBeInstanceOf(GuardRefused);
    expect((refused as Error).message).toContain(`${foreign.id} (someone-else`);
    expect(creates("create_server")).toEqual(createsBefore);
    expect(creates("create_network")).toEqual(networksBefore);
    here.mock.remove("cloud", "server", String(foreign.id));

    // ---- base: the ONE server; the facts hand-off --------------------------
    const base = yield* phase("base");
    expect(creates("create_server")).toEqual(createsBefore + 1);
    const facts = readFacts(factsFile)!;
    expect(facts).toMatchObject({
      version: 1,
      stage: scratch.stage,
      serverId: base.facts!.serverId,
      apiUnit: expect.any(String),
      workerUnit: expect.any(String),
      apiCodeHashV1: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const factsText = readFileSync(factsFile, "utf8");
    expect(factsText).not.toContain("PRIVATE KEY");
    expect(factsText).not.toContain("live-secret");
    expect(liveServers().map((s) => s.id)).toEqual([facts.serverId]);
    // The volume's device, which the live API reports once attached (the mock doesn't).
    here.mock.update("cloud", "volume", facts.volumeId, {
      device_path: `/dev/disk/by-id/scsi-0BS_Volume_${facts.volumeId}`,
    });

    // ---- re-running a completed phase: zero writes, zero SSH ---------------
    const [w0, c0] = [writes(), connects];
    yield* phase("base");
    expect([writes(), connects]).toEqual([w0, c0]);

    // ---- a phase whose assertion fails destroys nothing, and re-runs --------
    failAfterDeploy = true;
    const failed = yield* Effect.flip(phase("changed"));
    failAfterDeploy = false;
    expect((failed as Error).message).toContain("[changed] injected failure after the deploy");
    // The server, its state row and the change all survived the failure.
    expect(liveServers().map((s) => s.id)).toEqual([facts.serverId]);
    const afterFailure = yield* phase("status");
    expect(afterFailure.rows!.find((r) => r.fqn === "Server")?.id).toEqual(facts.serverId);
    expect((yield* here.sdk(Cloud.getVolume({ id: facts.volumeId }))).serverId ?? null).toEqual(
      null,
    );
    // Re-run: the deploy is already applied (zero writes, zero SSH); the checks pass.
    const [w1, c1] = [writes(), connects];
    yield* phase("changed");
    expect([writes(), connects]).toEqual([w1, c1]);

    // ---- the plan guard: a phase that would replace the server never deploys ----
    serverOverrides = { image: "ubuntu-24-04" };
    const w2 = writes();
    const replace = yield* Effect.flip(phase("restored"));
    serverOverrides = undefined;
    expect(replace).toBeInstanceOf(GuardRefused);
    expect((replace as Error).message).toContain("replace Server");
    expect((replace as Error).message).toContain("nothing was changed");
    expect(writes()).toEqual(w2);
    expect(creates("create_server")).toEqual(createsBefore + 1);

    // ---- the remaining phases, each re-run once (no-op) --------------------
    for (const name of ["restored", "services-removed", "website"] as const) {
      yield* phase(name);
      const [w, c] = [writes(), connects];
      yield* phase(name);
      expect({ phase: name, writes: writes(), connects }).toEqual({
        phase: name,
        writes: w,
        connects: c,
      });
    }

    // ---- facts that disagree with state: refused before anything ----------
    const good = readFileSync(factsFile, "utf8");
    writeFileSync(
      factsFile,
      JSON.stringify({ ...facts, serverId: "999999" } satisfies SharedFacts),
    );
    const mismatch = yield* Effect.flip(phase("website"));
    expect(mismatch).toBeInstanceOf(GuardRefused);
    expect((mismatch as Error).message).toContain("the facts record server 999999");
    const baseMismatch = yield* Effect.flip(phase("base"));
    expect(baseMismatch).toBeInstanceOf(GuardRefused);
    writeFileSync(factsFile, good);

    // ---- status: what state and the account hold ----------------------------
    const status = yield* phase("status");
    expect(status.rows!.map((r) => r.fqn)).toContain("Server");
    expect(status.account!.servers.map((s) => s.id)).toEqual([facts.serverId]);
    expect(status.account!.volumes.map((v) => v.id)).toContain(facts.volumeId);
    expect(reports.at(-1)).toContain(facts.serverId);

    // ---- destroy: everything gone, census clean, a tombstone ---------------
    yield* phase("destroy");
    expect(liveServers()).toEqual([]);
    expect(existsSync(factsFile)).toBe(false);
    expect(existsSync(tombstoneFileFor(factsFile))).toBe(true);
    // The stage's server is spent: base refuses to create another.
    const again = yield* Effect.flip(phase("base"));
    expect(again).toBeInstanceOf(GuardRefused);
    expect((again as Error).message).toContain("already spent its server");
    expect(creates("create_server")).toEqual(createsBefore + 1);
  }),
  { tags: ["provider:betterstack:cloud", "unit"], timeout: 120_000, exclusive: true },
);
