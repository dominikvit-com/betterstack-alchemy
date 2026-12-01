# cloud-service

Your own code on Better Stack Cloud, watched by Better Stack: the
`examples/hetzner-app` of this provider. One `AM1` server runs three
`Cloud.Service`s as systemd units:

| File | What it is |
| --- | --- |
| `src/shared.ts` | `Box` (the server, behind the `Wall` firewall with SSH, 3000 and 3001 open), `Data` (a 10 GiB ext4 volume), and the Better Stack resources that watch the Services: `Logs` (`Telemetry.Source`), `Errors` (`Errors.Application`), `WorkerAlive` (`Incidents.Heartbeat`) |
| `src/api.ts` | `Api`, an HTTP Service on port 3000: `/health`, a greeting from `Config`, the file the worker wrote to the shared volume. Its log source token, ingesting host and Sentry DSN arrive in `env` |
| `src/worker.ts` | `Worker`, a background Service (no port): writes `/data/hello.txt`, then pings the heartbeat every minute |
| `src/ping-service.ts`, `src/ping.ts` | `Ping`, an async Service on port 3001: a plain `fetch(request, env)` handler with no Effect, typed by `Cloud.InferEnv` |
| `alchemy.run.ts` | the stack: all of the above plus an `Incidents.Monitor` on the Api's `/health` |

## Deploy

From the repository root (the example imports the provider from `../../src`):

```sh
bun install
BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
  bunx alchemy deploy examples/cloud-service/alchemy.run.ts
```

The token must reach the Cloud, Telemetry, Errors and Uptime APIs (a global
API token; a Cloud-only team token can't create the source, application,
heartbeat or monitor). The server is billed (an `AM1`, monthly term).

In your own project, depend on `betterstack-alchemy`, `alchemy`, `effect`
and `@effect/platform-node` (the Service bootstrap runs on Node), import
`* as BetterStack from "betterstack-alchemy"`, and keep the same files.

## What a deploy does

1. Creates the firewall and its rules, the server (with Alchemy's deploy key
   and a cloud-init bootstrap that installs Node.js 26), the volume, the log
   source, the error application and the heartbeat.
2. Bundles each Service with Rolldown (`api.ts` and `worker.ts` with the
   Effect bootstrap, `ping.ts` with a few-KB `node:http` adapter).
3. Over SSH as `root`: waits for cloud-init, attaches and mounts the volume
   at `/data` (one mount, shared by Api and Worker), copies
   `/opt/<unit>/bundle.zip`, the env file (mode 600) and the unit, then
   `systemctl enable --now` + `restart`.
4. Waits until each unit is active and, for `Api` and `Ping`, until
   `GET /health` answers.
5. Creates the uptime monitor on `http://<server ip>:3000/health`.

Redeploying unchanged code is a no-op (no SSH at all). Changing code or
`env` re-copies and restarts the affected unit.

## Use it

The stack prints `apiUrl`, `pingUrl` and the commands below.

```sh
curl http://<ip>:3000/           # {"greeting":…,"mount":"/data","marker":"hello-from-worker"}
curl http://<ip>:3001/           # pong
ssh root@<ip> journalctl -u <workerUnit> -f
```

The private half of the deploy key is in the stack state (`Box.privateKey`);
`BetterStack.Cloud.Ssh(server)` opens a session from code.

## Tear down

```sh
bunx alchemy destroy examples/cloud-service/alchemy.run.ts
```

Services are removed first (units stopped and disabled, files and the
`/data` mount removed), then the server, volume and the Better Stack
resources.
