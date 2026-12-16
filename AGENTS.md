# betterstack-alchemy

An [Alchemy](https://alchemy.run) ("Infrastructure as Effects", v2, built on Effect 4) provider for
[Better Stack](https://betterstack.com): uptime monitoring, on-call, status pages, telemetry
(logs, metrics, dashboards), error tracking, and Better Stack Cloud (servers, networking,
managed databases, Kubernetes). Published to npm as `betterstack-alchemy`, MIT licensed.

It is a third-party provider that follows the same patterns Alchemy's first-party providers use
(`@alchemy.run/axiom`, `@alchemy.run/hetzner`, `@alchemy.run/aws`, …): an Effect-native SDK
generated the way [distilled](https://github.com/alchemy-run/distilled) generates its SDKs, and
resources written to Alchemy's reconciler doctrine on top of it.

This file is the contract every contributor (human or agent) works from. When something here
turns out to be wrong, fix this file in the same change.

## Reference checkouts

Reference repositories are cloned next to this repo in `../refs/` (run `scripts/setup-refs.sh`
to get them). They are read-only: never edit, commit, or build inside them unless a section
below says so.

| Path | What it is | Use it for |
| --- | --- | --- |
| `../refs/alchemy` | alchemy-run/alchemy @ `eb7d0a2b` | Provider patterns. Read `AGENTS.md` (Reconciler doctrine, Typed Error Doctrine, Speed doctrine, Documentation Generation) and `.claude/skills/alchemy-provider/{SKILL,review,docs}.md`. Closest packages: `packages/axiom` (token auth, flat resources), `packages/hetzner` (cloud servers, labels, list, nuke ordering, waiters). Tests: `packages/integration-tests/test/{Axiom,Hetzner}`. |
| `../refs/distilled` | alchemy-run/distilled @ `96f9f57c` | SDK patterns. `AGENTS.md`, `.agents/skills/distilled-sdk*/SKILL.md`, `packages/axiom` and `packages/hetzner` (single OpenAPI doc → SDK), `packages/dev/src/codegen` (the generator), `packages/core` (the runtime, published as `@distilled.cloud/core`). |
| `../refs/betterstack-openapi` | Better Stack's official OpenAPI 3.1 documents (`incidents.json`, `telemetry.json`, `errors.json`, `cloud.json`, and `betterstack.json` for teams and account) from `https://betterstack.com/openapi/latest/<name>.json` | The authoritative API description, including `x-response-envelope`, `x-access`, `x-team-token` extensions. |
| `../refs/terraform-provider-betterstack` | BetterStackHQ/terraform-provider-betterstack @ `b933f395` (generated from Better Stack's API description; 93 resources, 114 data sources) | Resource semantics the OpenAPI does not carry: which resources exist, create-only vs updatable fields, replace rules, deletion protection, wait policies (`wait.go`, `Waits` in `bindings.go`), team selection, examples (`examples/`, `docs/`), a mock API (`mockapi.go`). |
| `../refs/pulumi-betterstack` | BetterStackHQ/pulumi-betterstack @ `0548807c` | `provider/cmd/pulumi-resource-betterstack/schema.json`: a JSON schema of every resource's inputs/outputs, enums, secrets and replace-on-change fields. |
| `../refs/npm-published/{hetzner,docker,frontend-frameworks,axiom}` | The **published** `@alchemy.run/*@2.0.0-beta.87` tarballs, unpacked | The model to copy when `../refs/alchemy` is ahead of what was published (e.g. `alchemy/Runtime/ServerHost` and `alchemy/Util/envFile` exist in the ref but not on npm). `hetzner/src/{Service,hosted,Bootstrap,Ssh,Server}.ts` and `hetzner/src/Website/` here compile against the same `alchemy` this repo installs. |
| `../refs/terraform-provider-better-uptime`, `../refs/terraform-provider-logtail` | The older per-product providers | Extra examples only. The unified provider wins on any disagreement. |

The **installed** `alchemy`, `effect`, `@distilled.cloud/core` and `@alchemy.run/test` packages in
`node_modules` are the API you compile against. `../refs/alchemy` may be ahead of the published
version: when a pattern there does not type-check here, follow the installed types.

## Layout

```
spec/                      API descriptions the SDK is generated from
  openapi/                 pinned copies of the official OpenAPI docs, exactly as published (account = `betterstack.json`)
  manual/                  hand-written descriptions of the data plane (ingest, heartbeat), which has no published spec
  patches/openapi/<api>/   RFC 6902 patches applied to an OpenAPI document before conversion
  patches/smithy/<api>/    patches applied to the converted model (sensitive members, error tags)
  manual/source/           dump of the Terraform provider's bindings and schemas, and the docs page of each operation
  catalog.json             every resource: namespace, name, type id, operations, status
scripts/                   repo tooling (spec fetch/extract, SDK convert+generate, build, docs)
src/
  sdk/                     Effect-native Better Stack SDK. NO imports from alchemy or from ../
    credentials.ts errors.ts retry.ts protocol.ts traits.ts index.ts     hand-written
    services/<api>.ts      GENERATED — never edit by hand; fix the spec/patch and regenerate
  Contributions.ts         what the alchemy CLI loads without the user's stack (auth)
  AuthProvider.ts          stored-profile + CI env credentials
  Credentials.ts           alchemy profile → sdk Credentials layer
  Providers.ts             ProviderCollection + providers() layer
  internal/                shared helpers (not exported from the package)
  <Namespace>/<Resource>.ts   resource contract + provider, co-located
  <Namespace>/index.ts
  index.ts
test/
  mock/                    offline mock of the Better Stack APIs, driven by the specs
  <Namespace>/<Resource>.test.ts
examples/                  runnable example stacks
```

Ownership rule: **a file has one owner at a time.** The task brief names the directories an
agent owns. Shared files (`src/Providers.ts`, `src/index.ts`, `src/<Namespace>/index.ts`,
`spec/catalog.json`, `package.json`) take single minimal insertions only — re-read before
editing, never rewrite wholesale.

## The SDK (`src/sdk`)

Built like a distilled package (`../refs/distilled/packages/axiom` is the model) on the published
`@distilled.cloud/core` runtime:

- `credentials.ts` — `Credentials` service holding an *effect* that resolves
  `{ apiToken: Redacted<string>, teamId?: string, endpoints }` per request. `endpoints` carries
  one base URL per API (`incidents`, `telemetry`, `errors`, `account`, and a Cloud URL template
  with the availability zone) so tests can point the SDK at the mock. `CredentialsFromEnv` reads
  `BETTERSTACK_API_TOKEN` and `BETTERSTACK_TEAM_ID`.
- `protocol.ts` — bearer auth; the JSON:API-style response envelope
  (`{ data: { id, type, attributes } }`, lists in `data` with `pagination.next`) is decoded by
  the protocol so operations return flat objects `{ id, ...attributes }`; the Cloud API has no
  envelope and its own error shape. Writes are flat JSON at the request root. `team_id` is
  injected as a query parameter from credentials when set (operations marked `NoSelector`
  excepted).
- `errors.ts` — typed, tagged errors per HTTP status (`NotFound`, `Unauthorized`, `Forbidden`,
  `UnprocessableEntity`, `TooManyRequests`, …) plus `UnknownBetterStackError`. Alchemy code only
  ever branches on typed tags (Typed Error Doctrine). A missing tag is a spec patch, never a
  string match in a resource.
- `retry.ts` — `Retry` service; providers install `DeployRetry.policy`.
- `services/*.ts` — generated operations, one module per API. Naming: the spec's `operationId`
  lowerCamelCased verbatim, as distilled does: `create_monitor` → `createMonitor`,
  `list_monitor` → `listMonitor`, `get_monitor`, `update_monitor`, `delete_monitor`. The manual
  specs use the same `verb_resource` ids. TypeScript members are camelCase; the wire
  is snake_case and the generator owns the mapping. Secrets are `Redacted`. List operations
  paginate (`.pages` / `.items`).

Generation uses distilled's own codegen (`@distilled.cloud/dev`, not published) from the
`../refs/distilled` checkout at dev time; the generated output is committed, so building,
testing and using this package never needs that checkout. `bun run sdk:generate` regenerates;
CI only checks that the committed output type-checks.

**Taking a newer API description.** Copy the five documents from `../refs/betterstack-openapi` into
`spec/openapi/` unchanged (`betterstack.json` is `account.json`), then run `bun run sdk:generate` and
`bun scripts/spec/generate.ts`. Both stop on what needs a decision: a patch that no longer applies, a
Cloud error code without a class (`scripts/spec/cloud-errors.ts`), a Terraform binding that is in no
document. Cloud's typed errors are read off the response descriptions ("with the code
`volume_attached`"), because the document has no list of them. Then read the diff of the request
types: a new request member becomes a prop by itself, so it needs a decision (replace, in place,
or left out because a child resource covers it), a doc line and a test.

## The provider (`src/`)

Namespaces follow Better Stack's own API grouping (and its Terraform provider):

| Namespace | API | Examples |
| --- | --- | --- |
| `Incidents` | `uptime.betterstack.com` | `Monitor`, `MonitorGroup`, `Heartbeat`, `HeartbeatGroup`, `StatusPage`, `OnCallSchedule`, `EscalationPolicy`, `Severity`, `Metadata`, `CatalogRelation`, `SlackIntegration`, … |
| `Telemetry` | `telemetry.betterstack.com` | `Source`, `SourceGroup`, `Collector`, `Dashboard`, `Alert`, `ExtractedMetric`, `Connection`, … |
| `Errors` | `errors.betterstack.com` | `Application`, `ApplicationGroup`, `Release`, `SlackIntegration`, … |
| `Cloud` | `<az>.betterstackcloud.com` | `Server`, `Network`, `Volume`, `Firewall`, `LoadBalancer`, `Postgres`, `KubernetesCluster`, … |
| `Account` | team management | `Team`, `TeamMember` |

- Resource type ids are `BetterStack.<Namespace>.<Resource>` (`BetterStack.Incidents.Monitor`).
  A Terraform name maps by dropping its product prefix and PascalCasing the rest:
  `betterstack_incidents_amazon_sns_integration` → `Incidents.AmazonSnsIntegration`,
  `betterstack_errors_slack_integration` → `Errors.SlackIntegration`,
  `betterstack_monitor` → `Incidents.Monitor`. `spec/catalog.json` is the authority.
- Users write:
  ```ts
  import * as BetterStack from "betterstack-alchemy";

  const monitor = yield* BetterStack.Incidents.Monitor("api", {
    url: "https://api.example.com/health",
    monitorType: "status",
  });
  ```
  and provide `BetterStack.providers()` to their stack.
- Props and attributes are camelCase TypeScript interfaces with JSDoc on every member. Props
  never use `Input<T>` in their declared type; `diff` receives `Input<Props>`, so narrow with
  `isResolved` before reading a property.
- Every resource follows the **Reconciler doctrine** (observe → ensure → sync): `reconcile`
  works for greenfield create, update, and adoption; `read` returns `undefined` only on the
  typed `NotFound`; `delete` is idempotent; `diff` returns `replace` when a create-only or
  identity field changes; `list` paginates and fails loudly; `lookup` finds an unmanaged
  resource by id. Async Cloud resources block until ready with a bounded waiter.
- Shared lifecycle scaffolding lives once in `src/internal/` — do not copy helpers per resource.
- Secrets (tokens, passwords, webhook secrets) are `Redacted` in props and attributes.
- JSDoc on each resource is the documentation source: a description, `@see` link to the Better
  Stack docs, and `### Section` + `**Example:**` blocks with code that type-checks.
- Terraform's `deletion_protection` is a Terraform-state-only guard (never sent to the API), so
  it has no equivalent here: `delete` just deletes. Use Alchemy's removal policy
  (`defaultRemovalPolicy` / `RemovalPolicy`) where a resource should be retained by default.
- Brand names keep their casing in resource names: `ClickHouse`, `MySQL`, `CloudWatch`,
  `PagerDuty`, `NewRelic`, `GitHub` (`Cloud.ClickHouse`, `Incidents.AwsCloudWatchIntegration`).

## Target: parity with `@alchemy.run/hetzner`

The bar for the `Cloud` namespace is Alchemy's Hetzner provider (`../refs/alchemy/packages/hetzner`,
docs in `../refs/alchemy/website/src/content/docs/hetzner`, examples `../refs/alchemy/examples/hetzner-*`),
including its sugar, not only CRUD resources:

| Hetzner has | Here |
| --- | --- |
| `Server`, `SshKey`, `Network`, `Firewall`, `Volume`, `VolumeAttachment`, `PlacementGroup`, `LoadBalancer`, `Certificate`, IPs | `Cloud.Server`, `Cloud.SshKey`, `Cloud.Network`, `Cloud.Firewall` (+ rules), `Cloud.Volume`, `Cloud.ServerPrivateIp`, `Cloud.PlacementGroup`, `Cloud.LoadBalancer` (+ services, targets), `Cloud.Certificate`, `Cloud.ReservedIp`, plus what Hetzner lacks: managed Postgres/MySQL/ClickHouse/Kafka/Valkey, Kubernetes, object cache |
| `Service` — an Effect program bundled with Rolldown, copied over SSH and run as a systemd unit on a `Server` (`Platform`, `Bootstrap.ts`, `hosted.ts`, `Ssh.ts`); HTTP (`fetch` + `/health`) and background forms; `env`; container form | `Cloud.Service` with the same DX and props, on a `Cloud.Server` |
| `MountVolume` binding | `Cloud.MountVolume` |
| `Website.<Framework>` composites (Astro, Nextjs, Nuxt, ReactRouter, SolidStart, SvelteKit, TanStackStart, Vinext, Vite, Vocs, Waku, StaticSite, …) built on `alchemy/Website/Server` + `@alchemy.run/frontend-frameworks` | `Cloud.Website.<Framework>` — same set, same shared props |
| `Catalog` lookups (server types, images, locations) | `Cloud` lookups for server types, images, versions, quota |
| Labels for ownership, `list`, nuke ordering | the Cloud API's equivalent (document the marker when there are no labels) |
| DNS (`Zone`, `RecordSet`, DNS bindings) | Better Stack has no DNS product: `domain` on websites goes through Alchemy's provider-agnostic `alchemy/DNS/Adapter` so another provider's DNS can be used |
| docs hub (what-is, setup, compute, data, networking, frontend, 4-part tutorial) and `examples/hetzner-*` | `docs/` hub and `examples/cloud-*` with the same structure |

Beyond Hetzner's shape, Better Stack is also the observability side: a `Service` or `Website` on
Better Stack Cloud should be wireable to `Telemetry.Source`, `Incidents.Monitor` /
`Incidents.Heartbeat` and `Errors.Application` created in the same stack.

## Scope: all of Better Stack

The goal is the whole product surface with the depth of a first-party Alchemy provider, not a
CRUD subset. `spec/catalog.json` is the order book; nothing is "a later phase" without a row.

| Deliverable | What "done" means |
| --- | --- |
| **Resources** — all 93 in the catalog (Incidents 32, Telemetry 16, Errors 7, Cloud 36, Account 2) | own file, own test file, offline lifecycle green, live where the policy allows, JSDoc with examples |
| **Lookups** — `X.lookup(...)` on every resource, plus read-only data (the Terraform provider's 113 data sources): server types, images, engine versions and types, quota, roles, IP list, dashboard templates, data regions, … | typed Effect functions per namespace, tested |
| **Cloud sugar** — `Cloud.Service`, `Cloud.MountVolume`, `Cloud.Website.<Framework>` | see "Target: parity with `@alchemy.run/hetzner`" |
| **Bindings** — what application code does against Better Stack at runtime, as `Binding.Service`s usable from any host (a `Cloud.Service`, a Cloudflare Worker, a Lambda): ingest logs/metrics into a `Telemetry.Source`, ping an `Incidents.Heartbeat`, create/acknowledge/resolve incidents, post status reports and updates, run Telemetry queries, register `Errors` releases | one binding per operation over the SDK, least privilege (the source's own ingest token where one exists), tested from a host |
| **Telemetry export** — send a stack's and its hosts' OpenTelemetry (logs, traces, metrics) to a `Telemetry.Source`, like `@alchemy.run/axiom`'s `Telemetry` | a layer + headers helper, tested offline |
| **Composition sugar** — one-call wiring between the halves: a `Service`/`Website` with its `Monitor`, `Heartbeat`, `Source` and `Errors.Application` | documented patterns and helpers where they remove real boilerplate |
| **Docs, examples, README** | hub in `docs/`, runnable `examples/`, every snippet type-checked |
| **Review gate** | `../refs/alchemy/.claude/skills/alchemy-provider/review.md`, adapted, clean |

## Tests

- Runner: `@alchemy.run/test` (`bun run test`). Every resource has its own
  `test/<Namespace>/<Resource>.test.ts`.
- **Offline by default.** `test/mock` serves the Better Stack APIs from the specs (the idea of the
  Terraform provider's `mockapi.go`), and tests run a real `stack.deploy` / update / replace /
  `stack.destroy` against it through the real SDK and provider. They must pass with no network
  and no credentials.
- **Live on request.** The same lifecycle runs against the real API under `bun run test:live`
  (`BETTERSTACK_TEST_MODE=live` plus `BETTERSTACK_API_TOKEN`). `bun run test` always sets
  `BETTERSTACK_TEST_MODE=offline`, so a token in the shell never turns the default suite live. Cloud resources cost money: their live
  tests additionally need `BETTERSTACK_TEST_CLOUD=1`. Live tests start and end with
  `stack.destroy()`, use deterministic names, and verify out-of-band through the SDK.
- **Live tests outside Cloud** (Incidents, Telemetry, Errors, Account) use the maintainer's
  *global* API token with `BETTERSTACK_TEAM_ID` set to a throwaway team kept for testing and
  `BETTERSTACK_TEST_LIVE_APIS=<api,…>`. Rules, because this is a real account with real people
  attached to it:
  - **Only the throwaway test team.** Never read-modify or write in any other team the token
    can reach. Never pass another `teamId` in a live test.
  - **Touch only what the test created.** Every object is named with `name("…")`
    (`alchemy-test-…`). Never update or delete an object the test did not create, never
    "clean the account", never run nuke. The team already holds one source and one dashboard
    that are not ours.
  - **Nothing may notify a human.** Monitors and heartbeats are created `paused: true` with
    `call`, `sms`, `email`, `push` and `criticalAlert` off; no live test creates an incident, an
    on-call event, a status report/update on a page with subscribers, a status-page subscriber
    with a real address, or an escalation step that reaches a person. Use `@example.com`
    addresses only where the API does not send mail to them; when it does (team member invites),
    the lifecycle is offline-only and the row is `blocked: notifies` in the catalog.
  - **`Account.Team` and `Account.TeamMember` are offline-only** (creating teams and inviting
    people is not reversible from here).
  - **Plan-gated features**: when the API refuses a create for plan/entitlement reasons, keep an
    ungated probe test asserting the exact typed error, skip-gate the lifecycle behind an env
    flag, and report the exact message. Stay small: a handful of objects at a time (free-plan
    quotas).
  - Afterwards, list through the SDK and confirm nothing named `alchemy-test-…` is left.
- **Stage isolation.** Test state lives in `.alchemy/state`, keyed by stack and stage, and is
  shared by every run in this checkout. Each agent exports its own `ALCHEMY_TEST_STAGE=<tag>`
  for every test command and runs **only its own test files** — never the whole suite while
  other agents work. `bun run test:live` prefixes the stage with `live_` so offline and live
  state never mix.
- **Live spend policy for Cloud (owner's decision, 2026-12-01).** Cloud live tests use the
  maintainer's *Cloud-scoped team token* (it is rejected by the Incidents, Telemetry, Errors and
  Account APIs), zone `us-west-2a`. Three gates, all read through `test/support`:
  - `BETTERSTACK_TEST_CLOUD=1` — free Cloud resources only: SSH keys, networks, firewalls and
    rules, placement groups, webhooks, read-only lookups. Agents may run these.
  - `BETTERSTACK_TEST_CLOUD_SERVER=1` — the **single** allowed server: one `AM1`, term
    `monthly`, with a volume, a private IP and a firewall attachment. Billing may not be
    prorated, so the budget is ONE server creation in total, not one at a time. Every live test
    that needs a server (Server, Volume attach, ServerPrivateIp, Service, Website) therefore
    lives in one suite that deploys one shared server and exercises everything on it; server
    replacement is tested offline only. **Only the maintainer sets this flag.**
  - `BETTERSTACK_TEST_CLOUD_BILLABLE=1` — everything else that bills (managed Postgres/MySQL/
    ClickHouse/Kafka/Valkey, Kubernetes, load balancers, reserved IPs, server pools, object
    cache, larger servers). **Never set by an agent or contributor** without the owner's
    explicit go-ahead.
  Never set `term: "annual"` in a test. A live test that leaves a resource behind is a bug:
  verify the account is empty afterwards through the SDK's list operations.
  **What the billable run of 2026-12-01 taught (read before setting the billable flag).** The
  owner allowed one round within a small credit; the resumable suites in `test/Cloud/live/`
  come from it. Resources bill per started hour up to a monthly cap, as Better Stack's docs
  say, but while a monthly-term resource RUNS the billing page shows a full month for it, and
  settles to the hours used only some minutes after the delete: mid-run the page read $150 for
  a round that cost a few dollars. Prices are public at `https://betterstack.com/api/v2/pricing?category=cloud`; usage (`/api/v2/usage`) needs a global token, so the Cloud token can't read it. The pricing
  page shows annual-term prices by default; monthly-term prices are 20% higher. So: tell the
  owner beforehand what the billing page will look like during a run; before a first billable
  run on an account, create and delete ONE cheap resource and have the owner read the page
  afterwards; keep every resource's lifetime short; and never leave one running.
- Assertions can fail: no always-true checks, no lists of acceptable tags.
- Speed doctrine: every retry/poll is bounded; per-test timeout ≤ 120 s offline; a hang is a bug
  to root-cause, never to re-run.

## Working rules

- Tooling: `bun` for install, scripts and tests. `bun run typecheck`, `bun run lint`,
  `bun run format`, `bun run test`, `bun run build`.
- Imports use explicit `.ts` extensions and `effect/<Module>` deep imports
  (`import * as Effect from "effect/Effect"`), as Alchemy does.
- Effect 4 APIs only (`Effect.result` + `Result`, `Context.Service`, …). Check the installed
  `effect` version before using an API from memory.
- No hand-written HTTP in `src/` outside `src/sdk`: every API call is an SDK operation.
- Never print, log, commit or write a secret to a tracked file.
- **Git: agents do not commit, push, create branches, or open PRs.** The maintainer commits at
  phase boundaries. Leave your work in the tree and report what you changed.
- Finish what you start: partial work may exist from an interrupted run — list your
  directories, read what is there, and finish rather than rewrite.
- Report honestly: what was built, what was verified and how (command + result), what is
  incomplete or unverified, and every deviation from this file with its reason.

## Licensing

MIT (`LICENSE`). `NOTICE` credits the sources this package derives from: Alchemy and distilled
(Apache-2.0) for patterns and the SDK runtime, Better Stack's Terraform/Pulumi providers
(Apache-2.0), and Better Stack's published OpenAPI documents (which carry no license statement)
for the API description. Keep `NOTICE` accurate when
vendoring or adapting anything.

## Alchemy API notes (published beta.87)

Established against the installed `alchemy@2.0.0-beta.87`, `@alchemy.run/test@2.0.0-beta.87`,
`effect@4.1.7` and `@distilled.cloud/core@1.0.0-rc.21`, and proven by `test/harness/`
(`BetterStackTest.Echo`, an in-memory resource with the full lifecycle). Copy its shape.

**Compiler.** `typescript@7.0.2` (`tsc`, the Go compiler) type-checks and emits against the
published declarations with `skipLibCheck`; no TS 7.1 beta or `tsrs` needed. `tsconfig.json`
checks everything (Bundler resolution, `.ts` imports); `tsconfig.build.json` emits `lib/` from
`src/` only. Emitted `.d.ts` keep `./X.ts` specifiers, exactly like alchemy's own `lib/`.

**Resource contract** (`import { Resource } from "alchemy/Resource"`):

```ts
type Resource<Type extends string, Props extends object | undefined, Attributes extends object,
  Binding = never, Providers = undefined, Lookup = never>
export type Monitor = Resource<"BetterStack.Incidents.Monitor", MonitorProps, MonitorAttributes,
  never, Providers, MonitorLookup>;            // Providers = the ProviderCollection class
export const Monitor = Resource<Monitor>("BetterStack.Incidents.Monitor");
```

`Monitor.lookup(props)` exists only when `Lookup` is not `never`. `Resource(type, { aliases,
defaultRemovalPolicy })` are the options.

**Provider** (`import * as Provider from "alchemy/Provider"`):
`Provider.effect(Monitor, Effect.gen(function* () { const op = yield* sdkOp; return {...} }))`
returns `Layer<Provider<R>, never, Req>` (the engine supplies `ResourceContext | Artifacts |
State`). `list` is optional (defaults to `[]`). Hook inputs (all also get `id`, `fqn`,
`instanceId`):

| Hook | Input | Returns |
| --- | --- | --- |
| `diff` | `olds: Props`, `news: Input<Props>`, `output: Attrs \| undefined`, bindings | `Diff \| void` |
| `read` | `olds: Props`, `output: Attrs \| undefined`, `previous?: Attrs` | `Attrs \| undefined` (or `Unowned(attrs)` from `alchemy/AdoptPolicy`) |
| `reconcile` | `news: Props`, `olds: Props \| undefined`, `output: Attrs \| undefined`, `session`, `bindings` | `Attrs` |
| `delete` | `olds: Props`, `output: Attrs`, `session`, `bindings`, `force?` | `void` |
| `list` | — | `Attrs[]` |
| `lookup` | `props: Lookup` | `Attrs \| undefined` |

Plus `stables?: (keyof Attrs)[]`, `nuke?: { singleton?, skip?, dependsOn? }`, `observe`,
`precreate`, `tail`, `logs`. Errors are the open `ProviderError = { _tag: string; message? }`:
inside a provider, SDK errors are still precisely typed, so `Effect.catchTag("NotFound", …)`
narrows there.

**Diff.** Return `{ action: "replace" }` (optionally `deleteFirst: true`) for a create-only or
identity change, `{ action: "update", stables: [...] }` for an in-place change,
`{ action: "noop" }` when nothing changed. Returning `undefined` (e.g. while `news` is
unresolved) makes the engine fall back to `havePropsChanged(olds, news)` → update/noop; it never
infers a replace. Narrow first: `import { isResolved } from "alchemy/Diff"; if
(!isResolved(news)) return undefined;` (`Diff`, `isResolved`, `havePropsChanged`, `deepEqual`
all live in `alchemy/Diff`).

**Unresolved props at plan time.** An upstream resource that is only *updated* in this deploy
exposes its `stables` (resolved, e.g. its `id`); one that is *created or replaced* exposes nothing,
so a downstream prop pointing at it is still an unresolved Output when `diff` runs. A `diff` that
returns `undefined` for unresolved props makes the engine plan an **update**, never a replace
(`Plan.ts`: `diff ?? havePropsChanged`), so a child moved to a parent created in the same deploy
would silently stay on the old parent. `crud` therefore checks its replace-keys one by one first:
an unresolved identity prop (a parent id, a slug) is treated as a new identity → `replace`; only
then does it return `undefined` for other unresolved props. Hand-written providers do the same
(`OnCallRotation.scheduleId`). Keep identity attributes in `stables` (`crud` always adds its key
members) so an upstream *update* never looks like a new identity downstream.

**Refresh and drift (out-of-band changes).** `alchemy deploy` never reads a resource whose props
are unchanged: the plan is a no-op and neither `read` nor `reconcile` runs, so an object deleted or
edited outside the stack stays that way after an unchanged deploy (`read` runs at plan time only
for a resource with **no state**, to decide adoption). Out-of-band changes are found and repaired
by drift: `alchemy drift` (detect; exit code 2 when drifted), `alchemy drift --repair`, or
`alchemy deploy --detect-drift` (check, offer repair, then deploy); programmatically
`Drift.detect` / `Drift.repair` from `alchemy/Drift`. Per resource it calls `read({ olds:
persisted props, output: persisted attrs })`, compares the result with the persisted attributes
(`deepEqual`), and on a difference calls `reconcile({ news: olds: persisted props, output: the
observed attrs })`; a missing object is recreated with `reconcile` (no `olds`/`output`) under the
same instance id. A changed prop also reaches the API (`reconcile` observes first). So: `read` must
return the same attributes the last deploy stored when nothing changed (volatile members such as
`status` or `lastCheckedAt` show up as drift whose repair writes nothing), and `reconcile` must
diff against `output`/the observed object, never `olds`, for anything the API returns — `crud`
does, for body members and for in-place props whose live value the API answers. Tests show this
with `Drift.repair({ name: stack.name, stage: stack.stage }).pipe(Effect.provide(stack.state))`
(`test/Cloud/Network.test.ts`, `test/Cloud/ClickHouse.test.ts`).

**Type checking.** `bun run typecheck` uses `tsconfig.check.json` (it maps two source-only alchemy
entries to their declarations; that mapping must not live in `tsconfig.json`, because Rolldown
follows tsconfig paths when bundling). Check by hand with `bunx tsc --noEmit -p tsconfig.check.json`.

**Not in beta.87:** `alchemy/DeployRetry` (it exists in `../refs/alchemy` but was not
published). `src/internal/DeployRetry.ts` reproduces its policy (transient/throttling/5xx/
timeout/locked, 250 ms × 2ⁿ capped at 5 s, 8 retries) with distilled's declarative backoff;
`providers()` installs it as `Layer.succeed(Retry, DeployRetry.policy)`. `Resource.ts` also
lacks the ref's `protected` flag on diff input and `omitRenamePolicy`; everything else used
here is identical to the ref.

**Provider wiring.** `src/Providers.ts` registers every namespace: `src/<Namespace>/index.ts`
exports `resources` (the resource classes, `as const`) and `providers()` (`Layer.empty` until
the first resource; then `Layer.mergeAll(MonitorProvider(), …)`). A wave agent only edits its
namespace's index: `export * from "./Monitor.ts";`, add `Monitor` to `resources`, add
`MonitorProvider()` to `providers()`. `BetterStack.providers()` is memoized. Credentials:
`Credentials.providedOrDefault()` — a `Credentials` layer provided from outside wins
(`BetterStack.providers().pipe(Layer.provide(BetterStack.fromApiToken({ apiToken })))`),
otherwise the AuthProvider (profile, or `BETTERSTACK_API_TOKEN` / `BETTERSTACK_TEAM_ID` in CI),
resolved lazily on the first API call — so `providers()` builds with no credentials at all.
Profile fields: `apiToken` (secret), `teamId`, `incidentsUrl`, `telemetryUrl`, `errorsUrl`,
`accountUrl`, `cloudUrl` (endpoint overrides; verified to reach `Credentials.endpoints`).

**Tests** (`@alchemy.run/test`):

- `const { test } = Test.make({ providers, state?, profile?, stage?, adopt?, dev?, limit? })`
  from `@alchemy.run/test/Alchemy`; `expect` from `@alchemy.run/test`.
  `providers: Layer<ROut, never, StackServices>` — a provider without cloud credentials needs no
  extra layer (the Echo provider is passed as-is).
- `test.provider(name, (stack) => Effect, { tags, timeout, retry, exclusive })`; `stack.deploy(
  effect)` returns the resolved attributes, `stack.plan(effect)`, `stack.destroy()`, `stack.stage`.
  State is a durable local store under `.alchemy/state`, namespaced by test file and test name;
  the harness always runs `stack.destroy()` after the body (even on failure). Start and end with
  `stack.destroy()` anyway.
- Stage defaults to `ALCHEMY_TEST_STAGE`, else `test_$USER` (a linked git worktree gets its
  own). Profile: `--profile <name>` sets `ALCHEMY_PROFILE` before test modules import;
  `ALCHEMY_HOME` relocates `~/.alchemy` (profiles, credentials).
- Runner: `alchemy-test [paths...]` discovers `*.test.ts`/`*.test.tsx` under the paths (default
  `./test`, skipping `node_modules` and dot-dirs); a non-path positional is a case-insensitive
  file substring filter. Flags: `-t <regex>` (full title `file > describe > name`),
  `--tags "<expr>"` (`&&`, `||`, `!`, `*`), `--exclude`, `--timeout <ms>` (default 120000),
  `--retry <n>` (default 2), `--concurrency <n>` (files, default 32), `--sequential`,
  `--stage`, `--profile`, `--fast` (sets `FAST=1`), `--dry-run`. One bun process for all files;
  module top level must be registration only. Full log in `.alchemy/log/test/`.
- One file: `bun run test test/Incidents/Monitor.test.ts` (args pass through the script). The
  offline `test` script already passes `--retry 0`: don't add it on the command line (the runner
  rejects a duplicate flag).
- Mode switch: `bun run test` sets `BETTERSTACK_TEST_MODE=offline`, `bun run test:live` sets
  `BETTERSTACK_TEST_MODE=live` (and `--retry 0`). The test helpers in `test/mock` decide
  mock-vs-live from this variable (live additionally requires `BETTERSTACK_API_TOKEN`), so a
  token in the shell never turns `bun run test` live.
- Tag every test `unit` / `local` / `live` plus `provider:betterstack:<namespace>`.

**CLI discovery.** A consumer's `alchemy` CLI walks from the cwd up, collects every
`dependencies`/`devDependencies` name from each `package.json`, reads each dependency's
`alchemy.contributes` and imports those specifiers through the dependency's own `exports`
(conditions `bun`, `import`, `node`, `default`). So `"alchemy": { "contributes":
["betterstack-alchemy/Contributions"] }` works as soon as a project depends on this package.
Verified with the packed tarball: `alchemy profile edit --add BetterStack --method stored --set
apiToken=… --no-input` stores `profiles/<name>/betterstack.json`, and `alchemy profile list`
shows `BetterStack (stored)`. The CLI needs `@effect/platform-node` (a peer of `alchemy`) in the
consumer project.

**Publishing.** npm ignores `publishConfig.exports` (pnpm applies it), so `prepack` writes the
published map into `exports` for `npm pack`/`npm publish` and `postpack` restores
`package.json` (`scripts/build.ts --prepack/--postpack`). Verified: the packed manifest resolves
`types`→`lib/*.d.ts`, `bun`/`worker`→`src/*.ts`, `default`→`lib/*.js`; `internal/*` is blocked
(`ERR_PACKAGE_PATH_NOT_EXPORTED`); a NodeNext consumer type-checks against `lib/`. Pack and
publish with npm only: `prepack` refuses to run under bun or pnpm (`bun pm pack`/`bun publish`
read `exports` before any script could rewrite it), and it refuses while a `package.json` backup
from an interrupted pack is left over (`scripts/build.ts`).

## Writing a resource

The recipe for every resource in `spec/catalog.json`. Exemplars to copy: `src/Incidents/Monitor.ts`
(many fields, secrets, write-only), `src/Incidents/MonitorGroup.ts` (generated name, update-only
`paused`, referenced by `Monitor.monitorGroupId`), `src/Cloud/SshKey.ts` (non-`id` key, in-place
actions, reserved slug), `src/Cloud/Network.ts` (Cloud scope, `unknown` id). Tests:
`test/<Namespace>/<Resource>.test.ts` beside them.

### 1. Read the catalog entry

`spec/catalog.json` → the resource's `operations` (SDK names: `get_heartbeat` → `getHeartbeat`
in `src/sdk/services/<api>.ts`), `idPath`/`pathParams` (the key), `createOnlyFields`,
`inPlaceOperations`, `writeOnlyFields`, `nullableOnUpdateFields`, `waits`, `lifecycle`,
`quirks`, `notes`, `references`. Fields are snake_case there, camelCase in the SDK.

### 2. The file: `src/<Namespace>/<Resource>.ts`

```ts
import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts"; // Cloud: TeamProp, ZoneProp, ZoneAttribute
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/** Props of {@link Heartbeat}. */
export interface HeartbeatProps extends Omit<Incidents.CreateHeartbeatRequest, "teamId">, TeamProp {}
/** Attributes of {@link Heartbeat}: the heartbeat as the API returns it. */
export interface HeartbeatAttributes extends Omit<Incidents.Heartbeat, "relationships"> {}
/** Props for {@link Heartbeat.lookup}. */
export interface HeartbeatLookup { /** The heartbeat's id. */ id: string; teamId?: string }

export type Heartbeat = Resource<"BetterStack.Incidents.Heartbeat", HeartbeatProps,
  HeartbeatAttributes, never, Providers, HeartbeatLookup>;

/** <description from the catalog> … @see <docs URL> … ### Section + **Example:** blocks … @resource */
export const Heartbeat = Resource<Heartbeat>("BetterStack.Incidents.Heartbeat");

export const HeartbeatProvider = () =>
  crud(Heartbeat, {
    ops: { create: Incidents.createHeartbeat, read: Incidents.getHeartbeat,
      update: Incidents.updateHeartbeat, delete: Incidents.deleteHeartbeat, list: Incidents.listHeartbeat },
    key: (heartbeat) => ({ id: heartbeat.id }),
    toAttributes: ({ relationships: _, ...heartbeat }) => heartbeat,
    nullOnRemove: [/* nullableOnUpdateFields, camelCased */],
    stables: ["id", "teamId", "createdAt"],
  });
```

**Props/attributes are derived from the SDK types** (`Omit<CreateXRequest, …>` plus
`Pick<UpdateXRequest, update-only fields>`, `Omit<X, "relationships">`): every member then carries
the spec's doc comment into the editor and no field list is maintained twice. Override a member
only to change its meaning (optional with a generated default, a create-only note, a typed `id`)
and give the override its own JSDoc. Team-scoped resources add `TeamProp`; Cloud resources add
`TeamProp`, `ZoneProp` and `ZoneAttribute` (the zone the object was created in is recorded and
used for every later call). Secrets stay as the SDK types them (`Redacted`).

### 3. `crud(resource, spec)` options

What `crud` derives by itself (don't declare it): request members come from each operation's
input schema; **replace** = create members − update members (minus `inPlace`/`ignoreChanges`)
plus `teamId`/`availabilityZone` plus every **key member the props carry** (a parent id, a slug —
also when it is an update path param; an unresolved one replaces too, see "Unresolved props" above); **update-only** = update members − create members, sent by an
update right after create; a member the response omits (write-only: passwords, `user_data`) is
compared against the previous props, never the live object, so it never causes a perpetual diff;
a no-op redeploy makes no API call; `NotFound` on read = gone, on delete = success; key members are
always `stables`; waits and create/delete retries take their budgets from a `WaitBudgets` layer
(`internal/budget.ts`, keyed `"<type>:<phase>"`, `"<type>"` or `"*"`; phases `create`, `update`,
`delete`, the in-place prop name, `retryCreate`, `retryDelete`; and the opt-in `recover`, which
only a `"<type>:recover"` or `"*:recover"` key sets: how long the lookup of an interrupted create
keeps listing while lists lag — off by default, because the engine runs that lookup before every
create), and every wait is bounded by
elapsed `Clock` time (at least two reads); a create whose wait ends `WaitFailed` deletes the object
again (a `WaitTimeout` leaves it for the next deploy, which finds it by its ownership marker or
generated name and waits for it again while it isn't ready; within one process an unfinished
create is read back by its key, whatever the lists say). A create is never re-sent blindly:
the SDK retries it only on throttling (`DeployRetry.createPolicy`); after a `5xx`, timeout or lost
connection `crud` first looks for the object (marker, or generated name) and re-sends only when
it finds none — a create with an explicit name that may already exist fails instead. During a
replacement only the replacement's own generation is ever taken over (never an older leftover).
Delete reads first and does nothing for an object already gone or still answering `goneWhen`;
a not-found-category error (`NotFound`, Cloud `*Destroyed`) on delete is success
(`internal/gone.ts`). Test these paths with `mock.failNext(match, { status: 502, afterApply: true })`
(the server applies the request, then answers the failure).

| Option | One line |
| --- | --- |
| `ops` | SDK operations `create`/`read`/`update`/`delete`/`list` (`list` must be paginated: `.items`). Omit `create`/`delete` for take-over resources. |
| `key` | Attributes → the members that address the object (`{ id }`, `{ slug }`, `{ sourceId, id }` for children). |
| `toAttributes` | Response → attributes when they differ (drop `relationships`, stringify an `unknown` id). |
| `physicalName` | `{ prop, maxLength?, lowercase? }`: a required name/slug generated with `createPhysicalName` when omitted; kept across updates. |
| `replaceOn` | Extra props that replace (rarely needed: key members and create-only members are derived). |
| `ignoreChanges` | Create-only props whose change neither replaces nor updates (catalog `createOnlyNoReplaceFields`). |
| `deleteFirst` | `(news, olds) => boolean`: replace by deleting first (a unique name the replacement reuses). |
| `echo` | Props the API never returns that the attributes keep (`serverIds`). |
| `nullOnRemove` | Props sent as `null` when removed from the config (catalog `nullableOnUpdateFields`). |
| `sentWith` | `{ prop: other }`: the API takes `prop` only together with `other`, so an update that sends one sends both (`sourceType` with `sourceId`). |
| `inPlace` | `{ prop: { items: true, add, remove, onCreate? } }` or `{ prop: { set, matches? } }`: sync through action endpoints (catalog `inPlaceOperations`), optional `wait`. `matches(desired, live, previous)` replaces the default comparison (subset against the live value, else the previous props) when the live value isn't comparable: `matchesPrevious` (the API extends the list: `connectedSourceIds`), `variablesMatch` (by name, ignoring built-ins) in `internal/fields.ts`. |
| `goneWhen` | `(response) => boolean`: an object that still answers but is gone (`status: "destroyed"`). |
| `wait` | `{ create?, update?, delete? }` `WaitPolicy` (`until`, `failWhen`, `timeout`, `interval`) from the catalog `waits`; fails with `WaitTimeout`/`WaitFailed`. |
| `retryCreate` | `{ while(error, props), timeout }`: bounded create retry on a typed error (a slug reserved after delete); `props` are as declared, and `while` may return an `Effect<boolean>` that looks something up (a name held by another live object fails at once). |
| `beforeDelete` | `(attrs) => Effect`: detach/release before delete (catalog `releaseBeforeDelete`). |
| `retryDelete` | `{ while(error), timeout }`: bounded delete retry on a typed retryable error (`deleteRetryCodes`). |
| `readViaList` | `{ input(attrs), match(item, attrs) }`: read through the list when there is no get (catalog `readViaList`). |
| `list` | `false` when the API can't enumerate it, or `{ input?, parents? }` to enumerate children per parent. |
| `lookup` | A lookup that carries every key member (or `key(lookup)` maps it to them) reads by key; otherwise `{ match(lookup, item) }` lists — under the lookup's parent, with the lookup's members as list filters where the list takes them, gone objects excluded — and needs exactly one match: none → `undefined`, several → typed `AmbiguousLookup`. Make `XLookup` a union (`{ id } \| { name }`) with every member documented. |
| `adoptBy` | `{ key(props) }` (explicit unique name) or `{ match(props) }`: finds an existing object for `--adopt` (a child is searched under the props' parent; more than one match is `AmbiguousLookup`); reported `Unowned` unless it carries this resource's ownership marker (the generation being replaced is reported absent). Return `undefined` when props don't identify one (e.g. a generated name). |
| `takeOver` | `(props) => key`: resources with no create (`adopt, noRemoteDelete`): reconcile manages the object the props name; a missing one fails with the typed `TakeOverTargetNotFound { type, key }`. |
| `compare` | `{ prop: "subset" }`: settings the API merges on update or answers richer than it takes them (Errors `notifications`, `jsTagConfiguration`, escalation `steps`, catalog `attributes`, rule-based integrations' rules — `ruleBasedCompare`): only the declared members must match the live value, list items position by position, and members the API never returns (`customBucket.secretAccessKey`) compare against the previous props. |
| `owner` | `{ metadata: "metadata" }` when the API keeps a `metadata` string map (stamps the `alchemy` marker, see `internal/ownership.ts`); otherwise **defaults to `"name"`** for every resource with a `physicalName` and a `list` op: an interrupted create is found again (and destroyed) by its generated name. Cloud resources document it with the "Ownership" JSDoc paragraph the exemplars use (`SshKey`, `Network`, `FirewallRule` for resources with neither). |
| `stables`, `nuke` | Passed to the provider as-is. |

**Renaming a prop or attribute** of a released resource: wrap its provider in `withRenamed`
(`internal/renamed.ts`, e.g. `ObjectCacheBucket`) and test it with state under the old name. Without it
the saved state no longer names the object, so an upgrade replaces it and can't delete the old one.

Errors are only ever matched by typed `_tag` (`error._tag === "UnprocessableEntity"`). A missing
tag is an SDK/spec patch, never a message match. Don't fit a resource into `crud` by bending it:
`OnCallRotation` (replacing create, singleton under parent), `TeamMember` (create returns existing,
keyed by email), `Server`/`Volume` (in-place actions with waits on several fields), and
integrations without create are candidates for a hand-written `Provider.effect` built from
`internal/fields.ts` (`membersOf`, `same`, `pick`, `subsetMatches`), `internal/scope.ts`
(`resolveScope`), `internal/wait.ts` (`waitFor`), `internal/budget.ts` (`budgetsFor`),
`internal/ownership.ts` (`ownerOf`, `generationOf`, `withOwner`, `withoutOwner`, `markerOf`,
`belongsTo`, `isAlchemyOwned` — `Server` and `Volume` use them) and `internal/ops.ts` (operation
adapters that keep the input schema: `wrapOp`, `withInput`, `mapOutput`, `mapItems`, `withParent`,
`listWithParent`, `keepInput`). Typed errors for users live in `internal/errors.ts`
(`AmbiguousLookup`, `TakeOverTargetNotFound`) and `internal/wait.ts` (`WaitTimeout`, `WaitFailed`),
all exported from the package root.

### 4. Register it (three insertions in `src/<Namespace>/index.ts`)

```ts
import { Heartbeat, HeartbeatProvider } from "./Heartbeat.ts";   // with the other imports
export * from "./Heartbeat.ts";                                   // with the other exports
export const resources = [/* … */ Heartbeat, /* … */] as const;   // alphabetical
Layer.mergeAll(/* … */ HeartbeatProvider(), /* … */)               // alphabetical
```

Then `bun run exports:sync` only if you added a directory.

### 5. The test: `test/<Namespace>/<Resource>.test.ts`

Copy `test/Incidents/MonitorGroup.test.ts` (Incidents/Telemetry/Errors) or
`test/Cloud/Network.test.ts` (Cloud). Every file uses `test/support` (`providers`, `sdk`, `mock`,
`name`, `mode`, `enabled`), skips with `test.provider.skipIf(!enabled.<namespace>)`, tags
`["provider:betterstack:<namespace>", mode === "live" ? "live" : "unit"]`, and covers, each
starting and ending with `stack.destroy()`:

1. create → assert attributes and the object through `sdk(getX(...))`;
2. redeploy unchanged → `mock.requests()` shows no new write (offline);
3. update in place → same id, new value visible through `sdk`;
4. replace via a create-only field → new id, the old one `NotFound` (offline-only when it needs a
   second team or costs money);
5. delete (or edit) out of band through `sdk` → an unchanged redeploy does **not** notice (assert
   that), `Drift.repair` recreates (repairs) it — see "Refresh and drift" in the Alchemy API notes;
6. adoption with `Test.make({ providers: providers(), adopt: true })` of an object created through
   `sdk` (when `adoptBy` is set);
7. `list` contains it and `lookup` finds it (`Provider.findProvider(X)`);
8. destroy → `NotFound` through `sdk`;
9. a failure path asserting the typed error (`expect(error._tag).toEqual("UnprocessableEntity")`,
   in Cloud `"ValidationFailed"`, from `Effect.flip(stack.deploy(...))`).

Names come from `name("<suffix>")` (deterministic per stage), never `Date.now()` or random values.
Make every suffix unique across the suite (`name("monitor-group-adopt")`); tests in one file run
concurrently against one mock account.

Details the exemplars settled:

- Cloud creates need a team in the mock (the account has no default one): spread
  `const team = mode === "offline" ? { teamId: "t1" } : {}` into Cloud props and out-of-band
  creates. The live API takes the token's team when `team_id` is omitted.
- Failure path: use a value the API rejects. When the spec states the constraint only in prose, steer the mock offline with
  `mock.failNext({ operationId: "create_network" }, { status: 422 })` and send the genuinely
  invalid value, which the live API rejects.
- Assert "no writes" with `mock.requests().filter((r) => r.method !== "GET")` counts before/after.
- Offline-only cases (`test.provider.skipIf(mode !== "offline")`): replace via `teamId` (ids are
  per team in the mock: check `mock.all(api, resource)` by `attributes.team_id`), update-only
  fields after create (`r.method === "PATCH"`), action endpoints that need objects the live
  budget forbids (`mock.seed("cloud", "server", { ... })`).
- Live runs pass `--stage <something-unique>`: test state lives in `.alchemy/state` keyed by stack
  and stage, and another `bun run test` in the same checkout (another agent) otherwise shares and
  destroys those rows mid-run. Example:
  `BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a BETTERSTACK_TEST_CLOUD=1 bun run test:live test/Cloud/Network.test.ts --stage live_$USER`.
  Afterwards list the resource through the SDK and confirm nothing with the test prefix is left.

### 6. Checklist before you report

- [ ] Props/attributes derived from SDK types, every override documented; no `Input<T>` in props.
- [ ] JSDoc: catalog description, `@see` docs link (check it answers 200), `### Section` +
  `**Example:**` blocks; the example code also appears in a test or `examples/` so it type-checks.
- [ ] Create-only, in-place, write-only, nullable and wait semantics from the catalog are covered
  by `crud` options (or the derivation), and each quirk in `quirks` is handled or documented.
- [ ] Registered in the namespace index; the test file covers the nine cases.
- [ ] `bun run typecheck`, `bun run lint`, `bun run format`, `bun run test test/<Namespace>/<Resource>.test.ts` pass.
- [ ] Live only within the spend policy (see Tests); afterwards the account has none left.

## Docs

The docs site lives in `website/` (Astro + Starlight, its own `package.json` and lockfile, not
part of the npm package). Hub pages are hand-written in `website/src/content/docs/`; the API
reference under `website/src/content/docs/reference/` and `website/src/generated/` is generated
from JSDoc and types by `scripts/docs/` — never edit it by hand.

- **A change is not done until the docs are.** Changing a resource's props or behaviour, or adding
  a resource, binding, layer or lookup, means: run `bun run docs:gen`, commit the result, and update
  the hub page that covers it (the sidebar in `website/src/sidebar.ts` says which page that is).
  A new hub page goes into that sidebar too.
- **JSDoc is the reference.** Every exported resource/binding needs a description, an `@see`
  link to Better Stack's docs and at least one `### Section` + `**Example:**` block; every lookup
  in `<Namespace>/Reference.ts` a description. Generator tags (`@resource`, `@binding`, `@layer`,
  `@product`) go last.
- **Snippet convention.** Hub pages never paste TypeScript into a fence. Code lives in real files
  under `examples/docs-snippets/**` (first line `// file: <shown path>`, optional `// #region name` /
  `// #endregion name`, `// docs:hide` on lines that are checked but not shown) and is shown with
  `<Snippet file="…" region="…" />` or `<Snippet file="b.ts" diffFrom="a.ts" />`. Snippets import
  `betterstack-alchemy` (self-reference to `src/`) and are type-checked by `bun run typecheck` and
  `docs:check`. They live outside `website/` so they resolve the root `alchemy`/`effect`, not the
  website's deploy-time copies.
- **Commands** (root): `bun run docs:gen` (regenerate), `bun run docs:check` (fails on a stale
  reference, an undocumented or unlisted symbol, a hub page naming a symbol or reference page that
  no longer exists, a snippet that doesn't type-check, a pasted TypeScript fence, broken internal
  links in the built site, JSDoc gaps, or a JSDoc `**Example:**` that doesn't type-check (f: each
  block alone, wrapped in the snippets' imports; a block using names it doesn't declare is counted as
  context-dependent, listed with `--verbose`); `--only=a,b,c,d,e,f`, `--no-build`), `bun run website:dev`,
  `bun run website:build`. Both need `npm ci` in `website/` first. `cd website && npm run check`
  (astro check, scoped to the site by `website/tsconfig.json`, includes `alchemy.run.ts`).
  After changing `expressiveCode` options in `astro.config.ts`, delete `website/node_modules/.astro`
  before building: Astro's content cache keeps the old code-block CSS link in cached pages (check
  (d) reports it as a missing `/_astro/ec.*.css`).
- **Status** on `/compatibility/` and each reference page is `spec/catalog.json`'s derived
  `status` (so the site and `spec/CATALOG.md` agree); the test file only supplies the reason and
  flag (`scripts/docs/model.ts` `resolveStatus`, a new gate flag needs a line in `GATES`). Where
  the tree proves the catalog wrong (a `run` helper with a `mode !== "offline"` disjunct never
  runs live; a resource the shared server suite `test/Cloud/live/` deploys does), the test file
  wins and `docs:gen` prints the disagreement: fix `scripts/spec/lib.ts` `deriveStatus`. A live
  test existing is not a live run: dated live runs are recorded by hand in `spec/LIVE-RUNS.md` (what was proven,
  what it showed and what was not run); the Compatibility page carries only a short summary of
  it, by the owner's decision (2026-12-01: keep the site and README brief and confident, the
  full record in the repository); add a dated entry when you run one, and never imply more than it proved. The per-resource
  date shown in the status tables and on each reference page ("Last run against the real API")
  comes from `spec/live-runs.json`: add a symbol to a dated run there only after its live
  lifecycle passed, then `bun run docs:gen`.
- **Deploy**: Vercel's Git integration, project root `website/`, settings in
  `website/vercel.json` (see `website/README.md`): a push to `main` deploys production, a pull
  request gets a preview. No deploy workflow and no deploy secrets in this repository. Agents
  never deploy.

- **Design.** The structure follows Alchemy's provider hubs (alchemy.run's Hetzner/AWS docs: what
  is X, setup, a four-part tutorial, concept chapters, a generated API reference, sidebar ordered
  by reader concern). The UI follows Better Stack's own documentation (betterstack.com/docs): the
  owner's direction is that a reader should think "this looks like part of Better Stack's docs".
  The measured design system (fonts, type scale, the 224/96/680/96/184 column, header rows, code
  frames, callouts, tables, API-parameter rows, every colour with its source, and the deliberate
  contrast deviations) is the header comment of `website/src/styles/theme.css`; the furniture is
  `custom.css` and `website/src/components/**`. Reference shots of Better Stack's docs are in
  `website/.screenshots/reference/`, ours and side-by-side comparisons in `website/.screenshots/`
  and `website/.screenshots/compare/`. Brand limits: no Better Stack (or Alchemy) logo,
  wordmark, illustrations, brand-mark icons, product screenshots, copied CSS/JS, hotlinked assets
  or fonts (all fonts self-hosted via @fontsource, OFL); the site has its own mark, the
  "seal" (a ring, a down-pointing triangle and three rising strokes, one colour; the owner's
  choice, 2026-12-01: own artwork that nods to both projects and copies neither's logo), in two
  cuts: the small cut for 16-48px (`website/public/favicon.svg`, `SiteTitle.astro`, the social cards'
  `website/src/og/mark.ts`) and the display cut for larger sizes
  (`.github/assets/logo-{light,dark}.svg`, `website/public/apple-touch-icon.png`). Keep the cuts in step when one changes. It always
  appears with the "Unofficial" tag, and the landing page and every footer say plainly that it is an unofficial,
  community-maintained adapter not affiliated with or endorsed by Better Stack or Alchemy. AA
  contrast in both themes, keyboard navigation, no horizontal scroll at 390px. Change the look by
  rendering and looking (both themes, 1440 and 390), not by editing CSS blind.
- **Navigation.** One header row: brand + "Unofficial" tag, the three sections **Guides** (`/`),
  **API reference** (`/reference/`) and **Compatibility** (`/compatibility/`) with the current one
  marked, then a search icon button (⌘K / Ctrl+K), GitHub and the theme switch. No link to Better
  Stack's docs in the navbar (it stays in the footer notice and in page text). Each section has
  its own sidebar: `website/src/sidebar.ts` holds one group per section, `website/src/sections.ts`
  maps a route to its section (the one place), and `website/src/routeData.ts` (Starlight route
  middleware) renders only that section's group, lifted one level, with its top-level groups open
  by default; deeper groups open only on the current page's branch. On phones the section links
  sit at the top of the drawer (`components/starlight/Sidebar.astro`). No link in two places:
  `docs:check` (b) fails on a page listed twice, a hub/compatibility/reference page missing from
  or in the wrong section, or a header link not in its own section. Prev/next stay within a
  section.
- **Examples stay minimal and on-topic.** A snippet shows the least code for the resource or
  feature its page is about. OpenTelemetry is introduced only in tutorial Part 4 and the
  "Watching your services" guide (`observability/services.mdx`), with Effect's own OTel
  (`Effect.fn("…")` / `Effect.withSpan` spans, `Effect.annotateCurrentSpan` attributes,
  structured `Effect.log*` with `Effect.annotateLogs`, `Metric.counter` / `Metric.histogram`)
  exported through ONE layer, `BetterStack.Telemetry.Export({ source, serviceName })`, to a
  `Telemetry.Source` (`Telemetry.Telemetry` is a deprecated alias: never use it in docs).
  `examples/observability/` is the reference those pages mirror. Every other page and snippet
  stays minimal: no spans, metrics or export layer as background noise. The plain-HTTP bindings
  (`IngestLogs`, `IngestMetrics`, `ShipLogs`) keep one "when you are not using OpenTelemetry"
  section in Sources & ingest.
- **Social cards.** Each page's Open Graph/X image (`/og/<slug>.png`, 1200×630) is drawn at build
  time by `website/src/pages/og/[...slug].png.ts` (satori + sharp, static @fontsource WOFF fonts,
  no network); `routeData.ts` adds the `og:image`/`twitter:image` tags, only when `site` is set
  (a local build has the images, not the tags). The card is `website/src/og/card.ts`, the logo on
  it `website/src/og/mark.ts` (swap the logo there, one file). Change the card by opening the
  built PNGs, as for the pages. See `website/README.md`.
- **Diagrams** are `<Tree>` (`website/src/components/diagrams/`): containment is a border, a link
  an arrow. Arrows are routed after layout; when one would cross an unrelated box or a
  container's heading (most phone layouts), the figure lists its relations as text instead.
  Check a new diagram at 1440 and 390 in both themes.
