# Security policy

`betterstack-alchemy` is an unofficial, community-maintained project. It is not
affiliated with Better Stack or Alchemy: report vulnerabilities in Better Stack's
own services to Better Stack, and in Alchemy itself to the Alchemy project.

## Reporting a vulnerability

Report privately through GitHub: open the repository's **Security** tab and
choose **Report a vulnerability**
(<https://github.com/dominikvit-com/betterstack-alchemy/security/advisories/new>).
Please do not open a public issue, pull request or discussion for a
vulnerability.

Include what is affected (version or commit), how to reproduce it, and what an
attacker gains. Never include real API tokens, private keys, state files or
other secrets; redact them, or describe their shape instead.

This is a one-maintainer project with no service-level commitment. You can
expect an acknowledgement, a fix or a mitigation for confirmed issues in the
latest released version, and credit in the advisory if you want it.

## Supported versions

Only the latest published version receives fixes. Before 1.0, a fix may ship
in a new minor version.

## Scope

In scope: the code in this repository and the published `betterstack-alchemy`
package, including:

- leaks of secrets (API tokens, source tokens, heartbeat URLs, database
  passwords, deploy keys) into logs, errors, plan output, telemetry, or files
  other than the ones described below;
- `Cloud.Server`, `Cloud.Service`, `Cloud.Ssh` and `Cloud.Website`: SSH host
  verification, what is copied to a server and with which permissions, shell
  and unit-file quoting of values that reach the server;
- a deploy or destroy that changes or deletes objects the stack does not own;
- the release pipeline (`.github/workflows/`).

Out of scope: vulnerabilities in Better Stack's APIs or products, in Alchemy,
Effect, distilled or other dependencies (report them upstream; tell us if this
package needs to react), and anything that requires an attacker who can
already read your Alchemy state or your Alchemy profile.

## Trust model

What you should know when you deploy with this package:

- **State holds secrets in clear text.** Alchemy's default local state
  (`.alchemy/state`) stores every secret a resource returns (API-issued tokens,
  database passwords, connection strings, and the private SSH deploy key of
  every `Cloud.Server`) inside a `__redacted__` marker, in clear text. Keep it
  out of version control and readable only by you, or use a remote state store
  you trust. Plan output and resource attributes show these values as
  `(redacted)`.
- **Credentials.** The token in your Alchemy profile (or
  `BETTERSTACK_API_TOKEN`) is the deployer's: it can do whatever that token can
  do in Better Stack. A running `Cloud.Service` never receives it; a binding
  gives a Service the narrowest credential the product has (a source's ingest
  token, a heartbeat's URL, an application's DSN), and anything that calls the
  management API at runtime takes a token you pass explicitly.
- **Secrets on a server.** A `Cloud.Service`'s `env`, including bound secrets,
  is written in clear text to an env file on the server (`/opt/<unit>/env`,
  mode 600) and never placed on SSH command lines.
- **SSH host keys.** Every SSH connection (the deploy's readiness check,
  every `Cloud.Service` deploy, `Cloud.Ssh` sessions) checks the server's host
  key against a per-session `known_hosts`; `StrictHostKeyChecking=no` is never
  used. For a server created with this package's own bootstrap, the ed25519
  host key pair is generated on the deploying machine and installed by the
  first-boot user data, so even the first connection is verified
  (`hostKeyTrust: "pinned"`); the private half travels only in the server's
  user data, never in state, so whoever can read that user data (root on the
  server, Better Stack) could impersonate the host. A server with your own
  `userData`, or one recovered or adopted, is trust-on-first-use: the key seen
  at the first login is recorded and required afterwards
  (`hostKeyTrust: "first-use"`). With `bootstrap: false`, and for looked-up
  servers, no key is known and each `Cloud.Ssh` session trusts the key it is
  shown (with a warning). A mismatch fails with `SshError`
  (`reason: "host-key-mismatch"`) before anything is sent.
- **Ownership.** Cloud objects carry an `alchemy` entry in their `metadata`
  naming the stack, stage and resource that created them. Anyone who can write
  that metadata in your team can make an object look like yours to a deploy
  with no state for it; adoption of objects without the marker needs
  `--adopt`.
- **Billing.** Cloud resources bill from the moment they exist; a failed or
  interrupted deploy can leave billed objects behind until the next deploy or
  destroy converges them.
