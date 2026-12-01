# Contributing to betterstack-alchemy

Thanks for helping. `AGENTS.md` is the contract for how this package is built
(layout, SDK, provider doctrine, tests); read it before your first change.
This file covers setup, the day-to-day commands, live tests and releases.

`betterstack-alchemy` is an unofficial, community-maintained project, not
affiliated with Better Stack or Alchemy.

## Setup

Requirements: [Bun](https://bun.sh) 1.3 or later and Node.js 22.22.3+, 24.11.1+ or 25.1+
(Node runs `npm pack` / `npm publish` and the published `lib/` output;
everything else runs on Bun).

```sh
git clone https://github.com/dominikvit-com/betterstack-alchemy.git
cd betterstack-alchemy
bun install
```

That is all you need to build, type-check and run the offline test suite. The
offline `Cloud.Website` tests also build two small Astro projects; install them
once, or those two tests skip and say so:

```sh
bun install --cwd test/Cloud/Website/fixtures/astro-ssr
bun install --cwd examples/cloud-website-astro
```

## Commands

| Command | What it does |
| --- | --- |
| `bun run typecheck` | Type-check `src/`, `test/`, `scripts/` and `examples/` (`tsc --noEmit -p tsconfig.check.json`). |
| `bun run lint` | `oxlint` with `.oxlintrc.json`. |
| `bun run format` / `format:check` | `oxfmt` with `.oxfmtrc.json` (write / check only). Its `ignorePatterns` leave alone what is not ours to reformat: `spec/**` (pinned upstream documents and generated specs), Markdown, `lib/**`, the Website test fixtures (served byte for byte by the tests) and the docs generator's output (`website/src/generated/**`, `website/src/content/docs/reference/**`, compared byte for byte by `docs:check`). The generated SDK is formatted by `sdk:generate` itself. |
| `bun run test` | The offline suite: every `test/**/*.test.ts`, against the in-process mock of the Better Stack APIs. No network, no credentials. Runs with `--retry 0`: a flaky test fails instead of passing on a retry. |
| `bun run test:live` | The same suites against the real API; see [Live tests](#live-tests). |
| `bun run build` | Regenerate the export maps, then compile `src/` to `lib/` (ESM + `.d.ts` + maps) with `tsconfig.build.json`. |
| `bun run exports:sync` / `exports:check` | Regenerate / verify `exports` and `publishConfig.exports` in `package.json` from the `src/` tree. Run `exports:sync` after adding or removing a directory under `src/`. |
| `bun run readme:sync` / `readme:check` | Copy / verify the files under `examples/readme/` that `README.md` embeds. Edit the files, then sync. |
| `bun run docs:gen` / `docs:check` | Regenerate / verify the docs site's API reference (needs `npm ci` in `website/` first); see `AGENTS.md` → Docs. |
| `npm pack --dry-run` | List what would be published (`prepack` swaps in the published export map, `postpack` restores `package.json`). Use npm, not `bun pm pack`: see [Releasing](#releasing-maintainers). |

CI (`.github/workflows/ci.yml`) runs, offline and without secrets: install,
`typecheck`, `lint`, `format:check`, `exports:check`, `readme:check`, `test`,
`build` and `npm pack --dry-run`, and in a second job `docs:check`.

### Running tests selectively

The runner is `alchemy-test` (`@alchemy.run/test`), not `bun test`:

```sh
bun run test test/Incidents/Monitor.test.ts      # one file
bun run test test/Incidents                      # a directory
bun run test Monitor                             # file-name substring
bun run test -t "update"                         # test-name regex
bun run test --tags "unit && !slow"              # tag expression
bun run test --timeout 60000                     # debugging
```

Every run writes a full log to `.alchemy/log/test/` and prints its path.

**Stage isolation.** Test state lives in `.alchemy/state`, keyed by stack and
stage, and is shared by every run in this checkout. When more than one run
can happen at once in the same checkout (two terminals, several agents), give
each its own stage and run only your own files:

```sh
ALCHEMY_TEST_STAGE=alice bun run test test/Incidents/Monitor.test.ts
```

`bun run test:live` prefixes the stage with `live_`, so offline and live state
never mix.

## Live tests

Live tests run the same lifecycles against the real Better Stack API, in a
team you control. They create real objects; some cost money. Nothing in CI
runs them.

Use a **dedicated, throwaway Better Stack team** that holds nothing of value
and nobody watches, and these rules, because the team is a real account with
real people attached to it:

- **One team only.** Set `BETTERSTACK_TEAM_ID` to that team and never point a
  live test at another one.
- **Touch only what the test created.** Every object is named
  `alchemy-test-…` (from `name("…")` in `test/support`). Never update or delete
  anything a test did not create, and never run `alchemy nuke` against the team.
- **Nothing may notify a human.** Monitors and heartbeats are created paused
  with every notification channel off; no live test creates an incident, an
  on-call event, a status report on a page with subscribers, or an escalation
  step that reaches a person. A new live test keeps to this.
- **Account is offline-only.** `Account.Team` and `Account.TeamMember` create
  teams and invite people, which cannot be undone from here.
- **Clean up.** Afterwards, list through the SDK and confirm nothing named
  `alchemy-test-…` is left.

### Incidents, Telemetry, Errors

These need a global API token (or the product's team token) and the APIs you
want named in `BETTERSTACK_TEST_LIVE_APIS`:

```sh
BETTERSTACK_API_TOKEN=… BETTERSTACK_TEAM_ID=t123 \
BETTERSTACK_TEST_LIVE_APIS=incidents,telemetry,errors \
ALCHEMY_TEST_STAGE=alice bun run test:live test/Incidents/MonitorGroup.test.ts
```

An API not named in `BETTERSTACK_TEST_LIVE_APIS` is skipped. Features that
depend on the team's plan have their own gate on top, each set to `1` only on
a team whose plan has the feature (without it, a probe test asserts the API's
exact refusal and the lifecycle is skipped): `BETTERSTACK_TEST_PAID_INTEGRATIONS`,
`BETTERSTACK_TEST_ESCALATION_POLICIES`, `BETTERSTACK_TEST_ON_CALL_SCHEDULES`,
`BETTERSTACK_TEST_CATALOG`, and `BETTERSTACK_TEST_EXPORT` (OpenTelemetry export
into a real source).

### Cloud

Cloud tests need a token that reaches Better Stack Cloud (a Cloud team token
or a global token) and a zone, `BETTERSTACK_AVAILABILITY_ZONE=us-west-2a`.
Three gates, from free to billed:

| Gate | What runs | Who may set it |
| --- | --- | --- |
| `BETTERSTACK_TEST_CLOUD=1` | Free Cloud resources only: SSH keys, networks, firewalls and rules, placement groups, webhooks, read-only lookups. | Any contributor, on their own team. |
| `BETTERSTACK_TEST_CLOUD_SERVER=1` | The single shared live server suite (`test/Cloud/live/`): one `AM1` server, term `monthly`, with a volume, a private IP, a firewall, two Services and a static website. It bills. Run it phase by phase as the header of `test/Cloud/live/SharedServer.resumable.live.test.ts` describes. | The maintainer only. |
| `BETTERSTACK_TEST_CLOUD_BILLABLE=1` | Everything else that bills: managed databases, Kubernetes, load balancers, reserved IPs, server pools, the object cache, snapshots, larger servers. | The maintainer only, deliberately. |

Never set `term: "annual"` in a test. A live test that leaves a resource
behind is a bug: check the account through the SDK's list operations after
every run.

## How the package is put together

- `src/sdk/` is an Effect-native Better Stack SDK built the way
  [distilled](https://github.com/alchemy-run/distilled) builds its SDKs;
  `src/sdk/services/*.ts` are generated — fix the spec or a patch under
  `spec/patches/` and regenerate (`bun run sdk:generate`), never hand-edit.
- `src/<Namespace>/<Resource>.ts` holds one resource contract and its provider.
  Register it in `src/<Namespace>/index.ts` (export, `resources`, `providers`).
- `src/Providers.ts` wires every namespace into `BetterStack.providers()`;
  `src/AuthProvider.ts`, `src/Credentials.ts` and `src/Contributions.ts` connect
  it to Alchemy profiles and the `alchemy` CLI.
- `src/internal/` holds shared helpers; it is blocked from the published
  export map.

## Reference checkouts

The design follows Alchemy's first-party providers and distilled's SDKs, and
resource semantics come from Better Stack's Terraform and Pulumi providers.
`scripts/setup-refs.sh` clones those repositories into `../refs/` (next to
this checkout) at the commits listed in `AGENTS.md`, and downloads Better
Stack's OpenAPI documents into `../refs/betterstack-openapi/`:

```sh
scripts/setup-refs.sh              # or REFS_DIR=/somewhere scripts/setup-refs.sh
```

The refs are read-only and only needed to regenerate the SDK or the specs, or
to read patterns; building, testing and CI never touch them. When you bump a
pinned commit, update both the table in `AGENTS.md` and
`scripts/setup-refs.sh`.

## Pull requests

- Keep every CI step green (see [Commands](#commands)).
- New resources come with their offline test and JSDoc (description, `@see`
  link, a `### Section` with an `**Example:**`).
- JSDoc `**Example:**` blocks are type-checked by `bun run docs:check` (f)
  when they are self-contained; an example that uses names it doesn't
  declare is reported as context-dependent and not checked (`--verbose` lists
  them). Prefer self-contained examples, or put the same code in `examples/`
  (which `bun run typecheck` covers). Hub-page snippets under
  `examples/docs-snippets/` are always type-checked.
- Never commit secrets. Credentials belong in an Alchemy profile
  (`alchemy profile edit --add BetterStack`) or in environment variables.
- If you adapt code from another project, say so in the file's header and
  credit it in `NOTICE`.
- Add a line under "Unreleased" in `CHANGELOG.md` for anything a user would
  notice.

## Releasing (maintainers)

Publish with **npm** only. npm does not apply `publishConfig.exports`, so
`prepack` (`scripts/build.ts --prepack`) writes the published export map into
`package.json` and `postpack` restores it. `bun pm pack` / `bun publish` read
the manifest before `prepack` runs and would ship the repository's
source-only `exports`, so `prepack` refuses to run under bun (and under pnpm
and yarn, for which the swap is not verified). If a pack fails halfway,
`package.json` still holds the published manifest: `build`, `exports:sync`,
`exports:check` and the next pack then refuse to run and print the restore
command (`bun scripts/build.ts --postpack`).

1. Move the "Unreleased" notes in `CHANGELOG.md` under a heading for the new
   version, and set `version` in `package.json` to it.
2. Run the CI steps locally, then `npm pack --dry-run` and check the file list.
3. Commit, then tag and push: `git tag v<version> && git push origin v<version>`.
4. The `Release` workflow (`.github/workflows/release.yml`) checks that the tag
   matches `version`, runs the checks and the offline suite, builds, and runs
   `npm publish --provenance --access public`. A version with a pre-release
   part (`0.1.0-beta.1`) is published under the `next` dist-tag, any other
   under `latest`.

The workflow authenticates with npm trusted publishing (configure the package
on npmjs.com with this repository, workflow `release.yml` and environment
`npm`), or else with an `NPM_TOKEN` secret. Provenance requires the GitHub
repository to be public.
