# betterstack-alchemy

[Better Stack](https://betterstack.com) for [Alchemy](https://alchemy.run) v2. Declare uptime monitors, heartbeats, on-call schedules, status pages, telemetry sources and dashboards, error-tracking applications, and Better Stack Cloud servers, databases and Kubernetes clusters as Effect-native resources in one TypeScript program, and run Effect programs on those servers.

> **Unofficial.** This is a community-maintained package. It is not affiliated with, endorsed by, or supported by Better Stack or Alchemy.

## Status

- **Alchemy v2 is in beta**, and its APIs can change between betas. This package is built and tested against `alchemy@2.0.0-beta.87` exactly (Effect 4, `effect@^4.1.7`), and declares that version as its peer dependency.
- **Pre-release.** The package has not had a 1.0 release; see [CHANGELOG.md](CHANGELOG.md).
- **Offline tests** cover all 102 resources: each has its own test file that deploys, updates and destroys it (and, where the resource allows, replaces, adopts and repairs drift) against an in-process mock of the Better Stack APIs (`bun run test`).
- **Live tests.** 33 resources have a live lifecycle test that runs against the real API under `bun run test:live`; the rest are gated because they need a paid plan, bill money, or would notify people. A live test being available is not a record that it passed on a given date or on your plan.
- **Verified against the live API (2026-12-01).** One `AM1` server, created and exercised by the shared live suite: boot, deploy-key login, a volume created, attached, grown, detached, re-attached and mounted, a private IP, in-place network, firewall, rename and metadata changes, two `Cloud.Service`s deployed, updated and removed, and a `Cloud.Website.StaticSite`. `alchemy destroy` removed the server, the volume, the networks, the firewall and its rules, the placement group and the deploy key; deleting the test's own SSH key failed with `SshKeyInUse`, because a server destroyed in the console still listed it until Better Stack purged that record (`Cloud.SshKey` now detaches a key from every server before deleting it, and in that one case fails with a typed `SshKeyHeld` naming the server). The same day, the free Cloud resources' live tests, the Incidents, Telemetry and Errors live tests that notify nobody, and `Telemetry.Export` into a real source passed.
- **Not verified against the live API:** server rescale and replacement, moving a volume, managed databases (and their migrations), Kubernetes, load balancers, reserved IPs, server pools, the object cache, snapshots, website frameworks other than `StaticSite`, and plan-gated Incidents features. The canonical, dated list is the "Live verification" section of the Compatibility page ([source](website/src/content/docs/compatibility.mdx), on [the docs site][docs] at `/compatibility/#live-verification`).
- **Cloud and Account have no public OpenAPI document.** Their API descriptions were written from Better Stack's Terraform provider and API reference pages, so an offline pass for them means the code agrees with that reading of the API.

## Install

```sh
npm install betterstack-alchemy alchemy@2.0.0-beta.87 effect @effect/platform-node
```

`pnpm add` and `bun add` take the same package list. `@effect/platform-node` is needed by the `alchemy` CLI and by `Cloud.Service`. Add, only when you use them:

| You use | Also install |
| --- | --- |
| `migrations` on `Cloud.Postgres` | `@alchemy.run/sql@2.0.0-beta.87 pg` |
| `migrations` on `Cloud.MySQL` | `@alchemy.run/sql@2.0.0-beta.87 mysql2` |
| `Cloud.Website.<Framework>` (including `StaticSite`) | `@alchemy.run/frontend-frameworks@2.0.0-beta.87` and your framework |

Node.js 22.22.3+, 24.11.1+ or 25.1+ (the versions the `alchemy` CLI accepts), or Bun.

## Credentials

Store a Better Stack API token in an Alchemy [profile](https://alchemy.run/environments/profiles):

```sh
npx alchemy profile edit --add BetterStack
```

With `CI=true`, Alchemy reads the environment instead:

| Variable | |
| --- | --- |
| `BETTERSTACK_API_TOKEN` | required: a global API token, or a team API token |
| `BETTERSTACK_TEAM_ID` | the team to act in, such as `t123`; needed with a global token that reaches several teams |
| `BETTERSTACK_AVAILABILITY_ZONE` | the default Cloud availability zone, such as `us-west-2a`; Cloud resources need a zone from here, the profile, or their own `availabilityZone` prop |

Which token reaches what:

| Token | Reaches | Namespaces |
| --- | --- | --- |
| Global API token | every product, in every team it can access | all five, including `Account` |
| Incidents team token | uptime monitoring, on-call, status pages | `Incidents` |
| Telemetry team token | sources, collectors, dashboards, metrics, error tracking | `Telemetry`, `Errors` |
| Cloud team token | servers, networking, storage, managed services, Kubernetes | `Cloud` |

A team token used for another product's resource is refused with `401`. A profile holds one token, so a stack that declares a server and the monitor that checks it needs a global token.

## Example

A server, an Effect program running on it, and an uptime monitor that watches it. The two files below are [`examples/readme/`](examples/readme/), which the repository type-checks.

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

```sh
BETTERSTACK_AVAILABILITY_ZONE=us-west-2a npx alchemy deploy
```

`alchemy deploy` creates the server (billed: see [Costs and safety](#costs-and-safety)), waits until it accepts SSH, copies the bundled program over and runs it as a systemd unit, waits for `/health`, then creates the monitor. `alchemy destroy` removes all three.

## What's in it

Five namespaces, following Better Stack's own API grouping. Resource type ids are `BetterStack.<Namespace>.<Resource>`.

| Namespace | API | Resources | For example |
| --- | --- | --- | --- |
| `Incidents` | Uptime | 35 | `Monitor`, `MonitorGroup`, `Heartbeat`, `StatusPage`, `OnCallSchedule`, `EscalationPolicy`, `Severity`, integrations |
| `Telemetry` | Telemetry | 16 | `Source`, `SourceGroup`, `Collector`, `Dashboard`, `DashboardChart`, `Alert`, `ExtractedMetric`, `Connection` |
| `Errors` | Error tracking | 7 | `Application`, `ApplicationGroup`, `Release`, `SlackIntegration` |
| `Cloud` | Better Stack Cloud | 42 | `Server`, `SshKey`, `Network`, `Firewall`, `Volume`, `LoadBalancer`, `Postgres`, `MySQL`, `ClickHouse`, `Kafka`, `Valkey`, `KubernetesCluster`, `ObjectCache` |
| `Account` | Team management | 2 | `Team`, `TeamMember` |

Resources offer `lookup` (find an object the stack does not manage) and take part in Alchemy's adoption (`--adopt`), drift detection and `alchemy nuke` where the API allows it; [`spec/CATALOG.md`](spec/CATALOG.md) lists the operations behind each one. Beyond the resources:

- **`Cloud.Service`**: an Effect program (or a plain async `fetch` handler) bundled with Rolldown, copied over SSH and run as a systemd unit on a `Cloud.Server`; HTTP and background forms, `env`, and a container form (an image archive built with Docker).
- **`Cloud.MountVolume`**: mount a `Cloud.Volume` into a Service.
- **`Cloud.Website.<Framework>`**: Astro, Foldkit, Next.js, Nuxt, Octane, React Router, SolidStart, SvelteKit, TanStack Start, Vinext, Vite, Vocs, Waku, and `StaticSite`, served by a `Cloud.Service`. A `domain` is published through Alchemy's provider-agnostic DNS adapters (Better Stack has no DNS product).
- **Migrations**: a `migrations` prop on `Cloud.Postgres` and `Cloud.MySQL`, run through `@alchemy.run/sql`.
- **Bindings** that give a running Service the narrowest credential that does the job: ingest logs and metrics into a `Telemetry.Source`, ship Effect logs, run Telemetry queries, ping or report an `Incidents.Heartbeat`, create incidents and status-page reports and updates, register `Errors` releases, hand a Sentry SDK an application's DSN.
- **Telemetry export**: `Telemetry.Export({ source })` sends a deployed host's OpenTelemetry spans, logs and metrics to a `Telemetry.Source`.
- **Reference data**: typed lookups per namespace, such as Cloud server types and their availability, images, managed-database plans and engine versions, Kubernetes versions, and quota.

## Costs and safety

- **Cloud resources bill.** Servers, volumes, managed databases, Kubernetes clusters, load balancers, reserved IPs, server pools, the object cache and snapshots cost money from the moment they exist. An account's first billable create is refused with a typed `PaymentRequired` error whose message carries Better Stack's payment link. In the 2026-12-01 live run, paying through that link made Better Stack create the server from the refused request, outside the deploy (it carried this package's ownership marker); that server was then removed in the console, and the suite created its own.
- **Ownership marker.** Cloud objects this package creates carry `"alchemy": "<stack>/<stage>/<resource>#<instance>"` in their `metadata` map (it takes one of the API's ten metadata slots). That is how a deploy finds an object whose create was interrupted, how `list` (and `alchemy nuke`) tells this stack's objects from others, and why an object without the marker is only taken over with `--adopt`. Cloud objects that have no `metadata` are recognised by their generated name instead.
- **State holds secrets.** Alchemy's default local state (`.alchemy/state`) stores every secret a resource returns in clear text, including API-issued tokens, database passwords and the private SSH deploy key of every `Cloud.Server`. Add `.alchemy/` to your `.gitignore`, protect the directory like a credentials file, or use a remote state store.
- **Drift.** An unchanged `alchemy deploy` does not read resources back, so changes made in Better Stack's dashboard stay until you run `alchemy drift` (detect), `alchemy drift --repair`, or `alchemy deploy --detect-drift`.
- **Destroy deletes.** Removing a resource from the stack deletes it, with its data (a `Telemetry.Source`'s logs, a database). Use Alchemy's removal policy to retain what must survive.

## Documentation

The documentation (guides, a four-part tutorial, the API reference generated from the JSDoc, and the per-resource compatibility status) is an Astro site in [`website/`](website/). It is not hosted yet: until it is, [read the pages on GitHub][docs] or run it locally with `bun run website:dev`. Every resource's JSDoc in `src/` is the reference.

<!-- The docs site is not deployed yet. Point this one URL at it when it is. -->
[docs]: https://github.com/dominikvit-com/betterstack-alchemy/tree/main/website/src/content/docs

## Contributing, security, licence

- [CONTRIBUTING.md](CONTRIBUTING.md): setup, tests (offline and live), and the release process.
- [SECURITY.md](SECURITY.md): how to report a vulnerability, and the trust model.
- Licensed under the [MIT License](LICENSE). Parts are adapted from Alchemy and distilled, and derived from Better Stack's API descriptions and Terraform/Pulumi providers, under the Apache License 2.0 ([`LICENSES/Apache-2.0.txt`](LICENSES/Apache-2.0.txt)); [NOTICE](NOTICE) lists what and where.

Better Stack is a trademark of Better Stack, Inc. Alchemy is a name of Functionless Corp. This project is not affiliated with either.
