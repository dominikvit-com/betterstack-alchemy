# Changelog

All notable changes to `betterstack-alchemy` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/). Until 1.0, a minor version may break the API.

## Unreleased

## 0.1.0-beta.2 — 2026-12-16

The SDK is now generated from Better Stack's own OpenAPI documents for Cloud and Account too
(version 3.1.5), instead of descriptions written by this project.

### Breaking

- `Cloud.ObjectCacheBucket`: the prop and attribute `objectProxyId` is now `objectCacheId`, as the
  API calls it. Rename it in your code; deployed buckets are kept, and the next deploy updates
  their saved state.
- `Cloud.ObjectCache`: the attribute `previousAccessKeyId` is `Redacted`.
- A value the Cloud API refuses (422) always fails with `ValidationFailed`. Some operations used to
  fail with `UnprocessableEntity`.
- `Account.TeamMember`: the typed error `RoleNotFound` is gone. The API takes the role's name
  itself, so an unknown one is refused by the API.
- `Cloud.Server` with `bootstrap: false`: list at least one key in `sshKeys`, as the API now
  requires.
- `Cloud.KubernetesCluster`: the typed error `KubernetesClusterHasNoWorkers` is gone, because the case
  it reported works now (see Changed).
- SDK (`betterstack-alchemy/sdk`): Cloud's action operations follow the official names. `addXNetwork` /
  `removeXNetwork` (and `Firewall`) are `attachXNetwork` / `detachXNetwork`, `rotateCredentialsX` is
  `rotateXCredentials`, `resetPasswordXUser` is `resetXUserPassword`, `enterRescueServer` /
  `exitRescueServer` are `enterServerRescue` / `exitServerRescue`, and `listServerEvent` is
  `listEvent`. Release and application ids in `createRelease` are strings.

### Added

- `Cloud.Server`: `nestedVirtualization`.
- `Incidents.OutgoingWebhookIntegration`: `paused`.
- `Telemetry.DashboardChart`: `exploreLinkUrl`.
- SDK: the pricing, usage, documentation search, secrets and feedback operations of the Account API.

### Changed

- `Cloud.KubernetesCluster`: `networkIds` and `firewallIds` can be set from the first deploy, before
  the cluster has any worker. Better Stack fixed the API, which used to drop them.
- `Cloud.SshKey`: a server destroyed outside the stack no longer blocks deleting its key, also
  fixed by Better Stack. `SshKeyHeld` now names only servers the key can't be detached from:
  stopped, locked, or a Kubernetes worker.
- `Cloud.Server`: `aiEngineerAccess` changes in place instead of replacing the server.
- `Telemetry.Exploration`: `sourceId` and `sourceType` change in place instead of replacing the
  exploration.
- `Incidents`, `Telemetry` and `Account` use the newer API versions (monitors v6, teams v4).

### Fixed

- `Telemetry.Source` and `Telemetry.Collector`: dropping one id from `connectedSourceIds` disconnects
  it. It used to stay connected.
- `Cloud.KafkaUser`: removing `privileges` from the config takes them from the user. They used to
  stay.
- `Cloud.Volume`: a create names the server's team, which the API requires with a global API token.
- `Cloud.Server`: writing out a default (`ddosProtection: false`) no longer replaces the server.
- Managed databases: a rescale that ends with the API saying it did not complete fails the deploy,
  even when the instance already shows the new type.

## 0.1.0-beta.1 — 2026-12-01

### Fixed

Found by running against the real Cloud API on 2026-12-01 (the record is `spec/LIVE-RUNS.md`):

- `Cloud.Volume`: a volume whose create failed on Better Stack's side (status `failed`) is
  treated as gone. The API keeps listing it and refuses to delete it (`409 volume_destroyed`),
  which used to fail a destroy.
- `Cloud.KafkaTopic` and `Cloud.KafkaUser`: `lookup` and `list` keep the cluster id, which the
  API's answers leave out.
- `Cloud.KubernetesCluster`: `kubeconfigRotatedAt` is current after a credential rotation.
- `migrations` on `Cloud.Postgres` and `Cloud.MySQL`: the connection falls back to the
  instance's IP address while its new DNS name is not resolvable yet, and MySQL migration files
  with several statements run.
- `Cloud.Service`: a deploy onto a port another unit already holds now fails, naming the
  process that holds it, instead of reporting success because the other unit answered
  `/health`. A first deploy that fails after its unit was installed removes the unit again.

- `Cloud.KubernetesCluster`: networks and firewalls are applied by the API to a cluster's
  workers only, and it silently ignores them while there are none. A create or update that asks
  for one without a ready worker now fails with the typed `KubernetesClusterHasNoWorkers`; with
  a worker the deploy waits until the API lists the attachment.
- `Cloud.Postgres` and `Cloud.MySQL`: a deploy that changes `replicaCount` waits until the
  replicas run (or are gone) instead of returning at once.
- `migrations`: a connection timeout on a new instance is retried for two minutes (a new
  MySQL instance's port opens some time after it reports `running`).

### Known issues

- After a failed update of a parent resource, a deploy that has the parent's configuration back
  at its previous values plans a replacement of the parent's children (see "Known issues" on the
  Compatibility page). Read the plan before applying it.
- `Cloud.Website.SvelteKit` does not build when the deploy runs under Bun (a fault in
  `@alchemy.run/frontend-frameworks@2.0.0-beta.87`); run the deploy with Node.

### Changed

- The docs site has a social preview image for every page, and the project has a logo.
- JSDoc on the snapshot schedules, Kafka, ClickHouse and Valkey records what the live run
  showed: a schedule's first snapshot comes within minutes, new passwords take a few seconds to
  be accepted, a ClickHouse `timezone` change takes about two minutes.

## 0.1.0-beta.0 — 2026-12-01

The first release. Built and tested against `alchemy@2.0.0-beta.87` and `effect@4.1.7`.

### Resources

102 resources in five namespaces, each with its own offline test file. Type ids are
`BetterStack.<Namespace>.<Resource>`; `spec/CATALOG.md` lists every one with its status.

- **Incidents** (35): monitors and monitor groups, heartbeats and heartbeat groups, status
  pages with their groups, sections, resources and subscribers, on-call schedules and
  rotations, escalation policies and groups, severities and severity groups, metadata,
  catalog relations and records, and the incoming/outgoing integrations (Amazon SNS, AWS
  CloudWatch, Azure, Datadog, Elastic, Google Monitoring, Grafana, New Relic, Prometheus,
  Splunk On-Call, PagerDuty, incoming email and webhooks, outgoing email and webhooks, Jira,
  Linear).
- **Telemetry** (16): sources and source groups, collectors and collector targets,
  dashboards with groups, sections and charts, explorations and exploration groups, alerts,
  extracted metrics, connections, AWS log group subscriptions, and the AWS account / GCP
  project settings of a source.
- **Errors** (7): applications and application groups, releases, and the Slack, Microsoft
  Teams, Jira and Linear integrations.
- **Cloud** (42): servers, server pools, SSH keys, networks and private IPs, firewalls and
  rules, placement groups, volumes, reserved IPs, certificates, load balancers with services
  and targets, managed Postgres (with databases and users), MySQL, ClickHouse, Kafka (with
  topics and users) and Valkey, Kubernetes clusters and node pools, the object cache and its
  buckets, OTLP exports, webhooks, and snapshots and snapshot schedules.
- **Account** (2): teams and team members.
- `lookup` on resources, typed (tagged) errors, and an ownership marker in the
  `metadata` of Cloud objects that lets a deploy recover an interrupted create.

### Cloud hosting

- `Cloud.Service`: an Effect program or an async `fetch` handler bundled with Rolldown,
  copied over SSH and run as a systemd unit on a `Cloud.Server`, in HTTP, background and
  container forms, with `env` and a `/health` gate.
- `Cloud.Server` provisions a managed deploy key and waits until the server accepts SSH.
- `Cloud.MountVolume` binding.
- `Cloud.Website.<Framework>` for Astro, Foldkit, Next.js, Nuxt, Octane, React Router,
  SolidStart, SvelteKit, TanStack Start, Vinext, Vite, Vocs, Waku and `StaticSite`, with
  `domain` through Alchemy's DNS adapters.
- `migrations` on `Cloud.Postgres` and `Cloud.MySQL` through `@alchemy.run/sql` (optional
  peer dependency).
- Reference data: server types and availability, images, managed-database plans and engine
  versions, Kubernetes versions, load balancer and object cache types, quota.

### Bindings and telemetry

- Incidents: create incidents, post status reports and status updates, ping and report
  heartbeats.
- Telemetry: ingest logs and metrics into a source, ship Effect logs, run queries.
- Errors: register releases, hand a Sentry SDK an application's DSN.
- `Telemetry.Export`: OpenTelemetry export of a deployed host's spans, logs and metrics to a
  `Telemetry.Source`.

### SDK

- An Effect-native Better Stack SDK (`betterstack-alchemy/sdk`) generated with distilled's
  code generator from Better Stack's OpenAPI documents (Incidents, Telemetry, Errors) and
  from hand-built descriptions of the Cloud and team-management APIs, on
  `@distilled.cloud/core`.

### Tooling

- Credentials from an Alchemy profile (`alchemy profile edit --add BetterStack`) or from
  `BETTERSTACK_API_TOKEN`, `BETTERSTACK_TEAM_ID` and `BETTERSTACK_AVAILABILITY_ZONE` in CI.
- An offline mock of the Better Stack APIs and a test suite that runs every resource's
  lifecycle against it; live tests behind explicit gates.
- A documentation site (`website/`) with an API reference generated from the JSDoc.
- CI: type-check, lint, format, export-map, README, offline tests, build, pack and docs
  checks; a tag-triggered npm release workflow with provenance.
