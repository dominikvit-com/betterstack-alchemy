/**
 * Live, billable, resumable (one phase per invocation, see `phased.ts`): a
 * server pool of `AM1` warm servers, one then two (two server creates).
 *
 * ```sh
 * export BETTERSTACK_AVAILABILITY_ZONE=us-west-2a BETTERSTACK_TEST_CLOUD=1 \
 *   BETTERSTACK_TEST_CLOUD_SERVER=1 BETTERSTACK_TEST_CLOUD_BILLABLE=1 ALCHEMY_TEST_STAGE=…
 * for phase in base grow destroy; do
 *   BETTERSTACK_TEST_POOL_PHASE=$phase BETTERSTACK_API_TOKEN=… bun run test:live \
 *     test/Cloud/live/ServerPool.live.test.ts || break
 * done
 * ```
 *
 * - `base`: a pool with `minSize: 1, maxSize: 1`; its warm server is read
 *   through the server list (`pool_id`).
 * - `grow`: `minSize: 2, maxSize: 2` in place (same id); a second warm server.
 * - `destroy`: the pool, then every server it booted must be destroyed.
 */
import { currentFile, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Core from "@alchemy.run/test/Core";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as BetterStack from "../../../src/index.ts";
import { waitFor } from "../../../src/internal/wait.ts";
import * as Cloud from "../../../src/sdk/services/cloud.ts";
import { enabled, mode, providers, sdk } from "../../support/index.ts";
import { guardedDeploy, phaseFromEnv, readJson, writeJson } from "./phased.ts";

const PHASES = ["base", "grow", "destroy"] as const;
type Phase = (typeof PHASES)[number];
const phase = phaseFromEnv("BETTERSTACK_TEST_POOL_PHASE", PHASES);
const active = mode === "live" && enabled.cloudBillable && phase !== undefined;

const options: Core.MakeOptions = { providers: providers() };
const scratch = Core.scratchStack(options, "server-pool", currentFile());
const { test } = Test.make({ ...options, state: scratch.state });

const SIZE: Record<Exclude<Phase, "destroy">, number> = { base: 1, grow: 2 };

const stackFor = (size: number) =>
  Effect.gen(function* () {
    return yield* BetterStack.Cloud.ServerPool("Pool", {
      image: "ubuntu-26-04",
      serverType: "AM1",
      minSize: size,
      maxSize: size,
    });
  });

interface Facts {
  poolId?: string;
  serverIds: Array<string>;
  observations: Record<string, unknown>;
}
const factsFile = `${process.cwd()}/.alchemy/live/server-pool-${scratch.stage}.json`;
const facts = () => readJson<Facts>(factsFile);
const record = (patch: Partial<Facts>) =>
  writeJson(factsFile, { serverIds: [], observations: {}, ...facts(), ...patch });
const observe = (key: string, value: unknown) =>
  record({ observations: { ...facts()?.observations, [key]: value } });

const poolServers = (poolId: string) =>
  sdk(Stream.runCollect(Cloud.listServer.items({}))).pipe(
    Effect.map((all) => Array.from(all).filter((s) => String(s.poolId ?? "") === poolId)),
  );

const run = (current: Phase) =>
  Effect.gen(function* () {
    if (current === "destroy") {
      const f = facts();
      yield* scratch.destroy();
      if (f?.poolId !== undefined) {
        const pool = yield* sdk(Cloud.getServerPool({ id: f.poolId })).pipe(
          Effect.map((p): Cloud.ServerPool | undefined => p),
          Effect.catchTag("NotFound", () => Effect.succeed(undefined)),
        );
        observe("destroy.pool", pool ?? "404");
        expect(pool).toBeUndefined();
        // Every server the pool booted goes away (bounded wait).
        const left = yield* waitFor(
          poolServers(f.poolId).pipe(
            Effect.map((servers) => servers.filter((s) => s.status !== "destroyed")),
          ),
          {
            until: (servers) => servers !== undefined && servers.length === 0,
            timeout: "10 minutes",
            interval: "10 seconds",
          },
          { resourceType: "test", phase: "pool-servers-gone" },
        );
        expect(left).toEqual([]);
        const all = yield* poolServers(f.poolId);
        observe(
          "destroy.poolServers",
          all.map((s) => ({ id: s.id, status: s.status })),
        );
        for (const id of f.serverIds) {
          const s = yield* sdk(Cloud.getServer({ id })).pipe(
            Effect.map((s): Cloud.Server | undefined => s),
            Effect.catchTag("NotFound", () => Effect.succeed(undefined)),
          );
          expect(s === undefined || s.status === "destroyed").toBe(true);
        }
      }
      return;
    }
    const size = SIZE[current];
    const before = facts();
    const { deployed: pool, actions } = yield* guardedDeploy(scratch, current, stackFor(size), {
      extraServers: size - (before?.serverIds.length ?? 0),
    });
    observe(
      `${current}.actions`,
      actions.filter((a) => a.action !== "noop"),
    );
    if (current === "grow") expect(pool.id).toEqual(before?.poolId);
    record({ poolId: pool.id });
    const warm = yield* waitFor(
      poolServers(pool.id),
      {
        until: (servers) =>
          servers !== undefined && servers.filter((s) => s.status === "pooled").length >= size,
        timeout: "15 minutes",
        interval: "10 seconds",
      },
      { resourceType: "test", phase: "pool-warm" },
    );
    observe(
      `${current}.poolServers`,
      warm!.map((s) => ({
        id: s.id,
        status: s.status,
        type: s.serverType,
        poolId: s.poolId,
        name: s.name,
      })),
    );
    record({
      serverIds: Array.from(
        new Set([...(before?.serverIds ?? []), ...warm!.map((s) => String(s.id))]),
      ),
    });
    const live = yield* sdk(Cloud.getServerPool({ id: pool.id }));
    observe(`${current}.pool`, live);
    expect(live.minSize).toEqual(size);
    expect(live.maxSize).toEqual(size);
    expect(warm!.length).toEqual(size);
    const provider = yield* Provider.findProvider(BetterStack.Cloud.ServerPool);
    expect((yield* provider.lookup!({ id: pool.id }))?.name).toEqual(pool.name);
  });

test.skipIf(!active)(
  `server pool phase: ${phase ?? "(BETTERSTACK_TEST_POOL_PHASE unset)"}`,
  Core.withProviders(run(phase ?? "destroy"), options, scratch.name),
  { tags: ["provider:betterstack:cloud", "live"], timeout: 30 * 60_000 },
);
