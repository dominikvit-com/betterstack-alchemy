<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
    <img alt="" src=".github/assets/logo-light.svg" width="88" height="88">
  </picture>
</p>

<h1 align="center">betterstack-alchemy</h1>

<p align="center">
  <a href="https://betterstack.com">Better Stack</a> as TypeScript, for <a href="https://alchemy.run">Alchemy</a> v2.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/betterstack-alchemy"><img alt="npm version" src="https://img.shields.io/npm/v/betterstack-alchemy/next?label=npm"></a>
  <a href="https://github.com/dominikvit-com/betterstack-alchemy/actions/workflows/ci.yml"><img alt="CI status" src="https://github.com/dominikvit-com/betterstack-alchemy/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/npm/l/betterstack-alchemy"></a>
</p>

<p align="center">
  <a href="https://betterstack-alchemy.dominikvit.dev"><b>Documentation</b></a> ·
  <a href="https://betterstack-alchemy.dominikvit.dev/tutorial/part-1/">Tutorial</a> ·
  <a href="https://betterstack-alchemy.dominikvit.dev/reference/">API reference</a> ·
  <a href="https://betterstack-alchemy.dominikvit.dev/compatibility/">Compatibility</a>
</p>

Declare uptime monitors, on-call schedules, status pages, telemetry sources and dashboards, error tracking, and Better Stack Cloud servers, databases and Kubernetes clusters as Effect-native resources in one TypeScript program. Then run your Effect programs on those servers, watched by the monitors you declared next to them.

> **Unofficial.** A community-maintained package, not affiliated with, endorsed by, or supported by Better Stack or Alchemy.

## Quick start

Install the package with Alchemy and Effect:

```sh
npm install betterstack-alchemy alchemy@2.0.0-beta.87 effect @effect/platform-node
```

Store a Better Stack API token in an Alchemy [profile](https://alchemy.run/environments/profiles):

```sh
npx alchemy profile edit --add BetterStack
```

Declare a server, an Effect program that runs on it, and an uptime monitor that watches it:

<!-- embed: examples/readme/src/api.ts -->
```typescript
// src/api.ts
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

// One AM1 server. Alchemy gives it a deploy key and installs Node.js on it.
export const Box = BetterStack.Cloud.Server("Box", {
  serverType: "AM1",
  image: "ubuntu-26-04",
});

// An Effect program, bundled and run as a systemd unit on Box.
export default class Api extends BetterStack.Cloud.Service<Api>()(
  "Api",
  { server: Box, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    return {
      // Answers every path, `/health` included: the deploy waits for `/health` to answer 2xx.
      fetch: Effect.succeed(HttpServerResponse.text("hello from Better Stack Cloud")),
    };
  }),
) {}
```
<!-- /embed -->

<!-- embed: examples/readme/alchemy.run.ts -->
```typescript
// alchemy.run.ts
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import Api from "./src/api.ts";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const api = yield* Api;

    // Better Stack checks the Service from outside and opens an incident when it stops answering.
    const uptime = yield* BetterStack.Incidents.Monitor("ApiUp", {
      url: Output.interpolate`${api.url}/health`,
      monitorType: "status",
    });

    return { url: api.url, monitorId: uptime.id };
  }),
);
```
<!-- /embed -->

Deploy it:

```sh
BETTERSTACK_AVAILABILITY_ZONE=us-west-2a npx alchemy deploy
```

`alchemy deploy` creates the server, waits until it accepts SSH, copies the bundled program over and runs it as a systemd unit, waits for `/health`, then creates the monitor. `alchemy destroy` removes all three.

The server is billed from the moment it exists: read [Before you deploy](#before-you-deploy) first. The two files are [`examples/readme/`](examples/readme/), which the repository type-checks. The [tutorial](https://betterstack-alchemy.dominikvit.dev/tutorial/part-1/) goes from a first server to a monitored Service in four parts.

## What's included

102 resources in five namespaces that follow Better Stack's own API grouping. Type ids are `BetterStack.<Namespace>.<Resource>`.

| Namespace | Covers | Resources | For example |
| --- | --- | --- | --- |
| `Incidents` | Uptime, on-call, status pages | 35 | `Monitor`, `MonitorGroup`, `Heartbeat`, `StatusPage`, `OnCallSchedule`, `EscalationPolicy`, `Severity`, integrations |
| `Telemetry` | Logs, metrics, dashboards | 16 | `Source`, `SourceGroup`, `Collector`, `Dashboard`, `DashboardChart`, `Alert`, `ExtractedMetric`, `Connection` |
| `Errors` | Error tracking | 7 | `Application`, `ApplicationGroup`, `Release`, `SlackIntegration` |
| `Cloud` | Better Stack Cloud | 42 | `Server`, `SshKey`, `Network`, `Firewall`, `Volume`, `LoadBalancer`, `Postgres`, `MySQL`, `ClickHouse`, `Kafka`, `Valkey`, `KubernetesCluster`, `ObjectCache` |
| `Account` | Team management | 2 | `Team`, `TeamMember` |

Resources have a `lookup` for objects the stack does not manage, and take part in Alchemy's adoption (`--adopt`), drift detection and `alchemy nuke` where the API allows it. [`spec/CATALOG.md`](spec/CATALOG.md) lists the operations behind each one.

Beyond the resources:

| Feature | What it does |
| --- | --- |
| [`Cloud.Service`](https://betterstack-alchemy.dominikvit.dev/compute/services/) | An Effect program, or a plain async `fetch` handler, bundled with Rolldown, copied over SSH and run as a systemd unit on a `Cloud.Server`. HTTP and background forms, `env`, and a container form built with Docker. |
| `Cloud.MountVolume` | Mounts a `Cloud.Volume` into a Service. |
| [`Cloud.Website.<Framework>`](https://betterstack-alchemy.dominikvit.dev/frontend/websites/) | Astro, Foldkit, Next.js, Nuxt, Octane, React Router, SolidStart, SvelteKit, TanStack Start, Vinext, Vite, Vocs, Waku and `StaticSite`, served by a `Cloud.Service`. A `domain` goes through Alchemy's provider-agnostic DNS adapters, because Better Stack has no DNS product. |
| Migrations | A `migrations` prop on `Cloud.Postgres` and `Cloud.MySQL`, run through `@alchemy.run/sql`. |
| Bindings | Give a running Service the narrowest credential that does the job: ingest logs and metrics into a `Telemetry.Source`, ship Effect logs, run Telemetry queries, ping an `Incidents.Heartbeat`, create incidents and status-page reports, register `Errors` releases, hand a Sentry SDK an application's DSN. |
| [`Telemetry.Export`](https://betterstack-alchemy.dominikvit.dev/observability/services/) | Sends a deployed host's OpenTelemetry spans, logs and metrics to a `Telemetry.Source`. |
| Reference data | Typed lookups per namespace: Cloud server types and their availability, images, managed-database plans and engine versions, Kubernetes versions, quota. |

## Requirements

- **Node.js** 22.22.3+, 24.11.1+ or 25.1+ (the versions the `alchemy` CLI accepts), or **Bun**.
- **`alchemy@2.0.0-beta.87`** exactly, with Effect 4 (`effect@^4.1.7`). `@effect/platform-node` is needed by the `alchemy` CLI and by `Cloud.Service`.
- `pnpm add` and `bun add` take the same package list as the `npm install` above.

Add these only when you use the feature:

| You use | Also install |
| --- | --- |
| `migrations` on `Cloud.Postgres` | `@alchemy.run/sql@2.0.0-beta.87 pg` |
| `migrations` on `Cloud.MySQL` | `@alchemy.run/sql@2.0.0-beta.87 mysql2` |
| `Cloud.Website.<Framework>`, including `StaticSite` | `@alchemy.run/frontend-frameworks@2.0.0-beta.87` and your framework |

## Credentials

A profile holds one token. Which token reaches what:

| Token | Reaches | Namespaces |
| --- | --- | --- |
| Global API token | Every product, in every team it can access | All five, including `Account` |
| Incidents team token | Uptime monitoring, on-call, status pages | `Incidents` |
| Telemetry team token | Sources, collectors, dashboards, metrics, error tracking | `Telemetry`, `Errors` |
| Cloud team token | Servers, networking, storage, managed services, Kubernetes | `Cloud` |

A team token used for another product's resource is refused with `401`, so a stack that declares a server and the monitor that checks it needs a global token.

With `CI=true`, Alchemy reads the environment instead of a profile:

| Variable | Purpose |
| --- | --- |
| `BETTERSTACK_API_TOKEN` | Required. A global API token or a team API token. |
| `BETTERSTACK_TEAM_ID` | The team to act in, such as `t123`. Needed with a global token that reaches several teams. |
| `BETTERSTACK_AVAILABILITY_ZONE` | The default Cloud availability zone, such as `us-west-2a`. Cloud resources need a zone from here, the profile, or their own `availabilityZone` prop. |

[Teams and tokens](https://betterstack-alchemy.dominikvit.dev/teams-and-tokens/) covers this in full.

## Status

This is a pre-release on top of a beta: Alchemy v2 is itself in beta and its APIs can change between betas, which is why the peer dependency is pinned to one exact version. See [CHANGELOG.md](CHANGELOG.md).

| Verification | Scope |
| --- | --- |
| **Tested offline** | All 102 resources. Each has its own test file that deploys, updates and destroys it, and where the resource allows also replaces, adopts and repairs drift, against an in-process mock of the Better Stack APIs. |
| **Tested live** | 33 resources have a live lifecycle test against the real API. The rest are gated because they need a paid plan, cost money, or would notify people. |
| **Run live on 2026-12-01** | One `AM1` server end to end (volume, private IP, network and firewall changes, two `Cloud.Service`s), the free Cloud resources, and the Incidents, Telemetry and Errors tests that notify nobody. Postgres, MySQL, Valkey, ClickHouse and Kafka with their snapshots, users and migrations, including restores, a Postgres replica and rescales. A load balancer, a reserved IPv6, a server pool, server rescale and replacement, moving a volume, server and volume snapshots. A Kubernetes cluster with a node pool. Websites: `StaticSite`, Astro, Vite, Next.js, Nuxt, React Router and TanStack Start. |
| **Not yet run live** | The object cache, reading from a replica, ClickHouse restores, reserved IPv4 addresses, a Kubernetes upgrade, the container form of `Cloud.Service`, seven website frameworks (SvelteKit, SolidStart, Vocs, Waku, Vinext, Octane, Foldkit), and plan-gated Incidents features. |

A live test being available is not a record that it passed on a given date or on your plan. The dated record of what was run, and the status of every resource, is on the [Compatibility page](https://betterstack-alchemy.dominikvit.dev/compatibility/#live-verification).

Cloud and Account have no public OpenAPI document. Their API descriptions were written from Better Stack's Terraform provider and API reference pages, so an offline pass for them means the code agrees with that reading of the API.

## Before you deploy

- **Cloud resources cost money.** Servers, volumes, managed databases, Kubernetes clusters, load balancers, reserved IPs, server pools, the object cache and snapshots bill from the moment they exist. Better Stack bills per started hour up to a monthly cap; while a resource runs, its billing page shows the full month, and settles to the hours used after the resource is deleted. An account's first billable create is refused with a typed `PaymentRequired` error whose message carries Better Stack's payment link; see [the first server of an account](https://betterstack-alchemy.dominikvit.dev/compute/servers/#the-first-server-of-an-account).
- **State holds secrets.** Alchemy's default local state (`.alchemy/state`) stores every secret a resource returns in clear text: API-issued tokens, database passwords, and the private SSH deploy key of every `Cloud.Server`. Add `.alchemy/` to your `.gitignore` and protect it like a credentials file, or use a remote state store.
- **Destroy deletes.** Removing a resource from the stack deletes it with its data, such as a `Telemetry.Source`'s logs or a database. Use Alchemy's removal policy to retain what must survive.
- **Drift is not checked on deploy.** An unchanged `alchemy deploy` does not read resources back, so changes made in Better Stack's dashboard stay until you run `alchemy drift`, `alchemy drift --repair`, or `alchemy deploy --detect-drift`.
- **Cloud objects carry an ownership marker.** Objects this package creates have `"alchemy": "<stack>/<stage>/<resource>#<instance>"` in their `metadata` map, taking one of the API's ten metadata slots. A deploy uses it to find an object whose create was interrupted, `list` and `alchemy nuke` use it to tell this stack's objects from others, and an object without it is only taken over with `--adopt`. Cloud objects that have no `metadata` are recognised by their generated name instead.

## Documentation

**[betterstack-alchemy.dominikvit.dev](https://betterstack-alchemy.dominikvit.dev)** has the guides, a four-part tutorial, the API reference generated from the JSDoc, and the per-resource compatibility status.

Its source is the Astro site in [`website/`](website/); run it locally with `bun run website:dev`. Every resource's JSDoc in `src/` is the reference, so it is also what your editor shows.

## Contributing, security, licence

- [CONTRIBUTING.md](CONTRIBUTING.md): setup, offline and live tests, and the release process.
- [SECURITY.md](SECURITY.md): how to report a vulnerability, and the trust model.
- [MIT License](LICENSE). Parts are adapted from Alchemy and distilled, and derived from Better Stack's API descriptions and Terraform and Pulumi providers, under the Apache License 2.0 ([`LICENSES/Apache-2.0.txt`](LICENSES/Apache-2.0.txt)); [NOTICE](NOTICE) lists what and where.

Better Stack is a trademark of Better Stack, Inc. Alchemy is a name of Functionless Corp. This project is not affiliated with either.
