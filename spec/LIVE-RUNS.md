# Live runs

The dated record of what has been run against the real Better Stack API: what each run
covered, what it showed, and what has not been run. The docs site shows the summary
([Compatibility](https://betterstack-alchemy.dominikvit.dev/compatibility/)); the per-resource
dates on the site come from [`live-runs.json`](live-runs.json) next to this file. Add a dated
entry here and the symbols there after a run passes, and never imply more than it proved.

## 2026-12-01: one Cloud server, end to end

One `AM1` server (zone `us-west-2a`, `monthly` term) was created by the shared live suite (`test/Cloud/live/SharedServer.resumable.live.test.ts`) and taken through six phases. Verified against the real API:

- `Cloud.Server`: an `AM1` with image `ubuntu-26-04` boots to `running`; Alchemy's deploy key logs in as `root`; cloud-init installs Node.js 26 from NodeSource. A rename and a `metadata` change apply in place, and the ownership marker survives them.
- `Cloud.Volume`: a 1 GiB volume is created and attached, grown to 2 GiB, detached and attached again. `Cloud.MountVolume` mounts it at a custom path and writes its `fstab` line once.
- `Cloud.ServerPrivateIp`: the private IP is configured on the server's interface.
- `Cloud.Network` attach and detach, and `Cloud.Firewall` detach and attach, in place on the running server.
- `Cloud.Service`: two Services on the server, an HTTP one with `/health` and a background worker, deploy, update with new code and a new `env`, and are removed cleanly.
- `Cloud.Website.StaticSite` on the same server serves its files with the expected content types.
- `alchemy destroy` removes the server, the volume, the networks, the firewall and its rules, the placement group and the deploy key.

Two things the run showed that the descriptions didn't:

- **An account's first billable create is refused.** Creating the server failed with the typed `PaymentRequired` error; its message carries a payment link, and paying through that link created the server from the refused request. See [Servers](https://betterstack-alchemy.dominikvit.dev/compute/servers/#the-first-server-of-an-account).
- **An SSH key a server holds can't be deleted.** Deleting the test's own SSH key failed with `SshKeyInUse`: a server still held it, including one destroyed outside the stack, whose record keeps the key until Better Stack purges it. `Cloud.SshKey` now detaches a key everywhere before deleting it and, for a server destroyed outside the stack, fails with `SshKeyHeld` until the record is purged. See [Servers](https://betterstack-alchemy.dominikvit.dev/compute/servers/#deleting-ssh-keys).

## 2026-12-01: the free resources

The live tests of the free Cloud resources (`Cloud.SshKey`, `Cloud.Network`, `Cloud.Firewall`, `Cloud.FirewallRule`, `Cloud.PlacementGroup`, `Cloud.Webhook` and `Cloud.Certificate`) ran against the real API with a team-scoped test token: 31 cases passed and 11 offline-only cases were skipped. The live tests of the Incidents, Telemetry and Errors resources that notify nobody (the rows marked **Live test available**) also passed, against a separate team kept for testing. Cases behind a plan flag were not run.

## 2026-12-01: OpenTelemetry export

`test/Telemetry/Export.live.test.ts` created its own `open_telemetry` source and ran `Telemetry.Export` with exactly the environment the layer binds onto a host. The source's ingesting host accepted traces and logs as OTLP/JSON and metrics as OTLP/protobuf (all 2xx), `Telemetry.IngestLogs` was accepted (202), the rows were queried back through the Query API seconds later, and the source was deleted. The exporter ran in a local Node.js process, not in a Service on a Better Stack server.

## 2026-12-01: databases, Kubernetes, load balancers and server changes

A second run the same day created one of each billable resource below in zone `us-west-2a`, took it through resumable phases (`test/Cloud/live/*.live.test.ts`), and deleted it within 20 minutes. Every phase named here passed against the real API; where a phase first failed, the fix is in the tree and the phase passed on its second run.

- `Cloud.Postgres` (`PG1`): create (running after about a minute), a real connection with `pg` and a query, `migrations` applied once and not again, `Cloud.PostgresDatabase` and `Cloud.PostgresUser`, an unchanged redeploy, in-place updates, credential rotation, drift, `Cloud.PostgresSnapshot` and `Cloud.PostgresScheduledSnapshot`, a rescale to `PG2` in place, and destroy.
- `Cloud.MySQL` (`MY1`): create, a real connection with `mysql2`, `migrations`, an unchanged redeploy, in-place updates, drift, `Cloud.MySQLSnapshot` and `Cloud.MySQLScheduledSnapshot`, and destroy. One credential rotation returned a password the server never accepted; the next deploy rotated again and that one worked.
- `Cloud.Valkey` (`VK1`): create, a real TLS connection (`AUTH`, `PING`, `SET`, `GET`), its snapshot and snapshot schedule, an unchanged redeploy, in-place updates, lookup, drift, rotation, destroy.
- `Cloud.ClickHouse` (`CH1`): create, `SELECT 1` over HTTPS, its snapshot and snapshot schedule, an unchanged redeploy, in-place updates (a new `timezone` takes about two minutes to reach the server), lookup, drift, rotation, destroy.
- `Cloud.Kafka` (`KA1`, one broker) with a `Cloud.KafkaTopic` and a `Cloud.KafkaUser`: create, a TLS connection to the bootstrap address, an unchanged redeploy, in-place updates, lookup, drift, rotation, destroy. Producing and consuming a message was not confirmed.
- `Cloud.LoadBalancer` (`LB1`) with a `Cloud.LoadBalancerService` and a `Cloud.LoadBalancerTarget`: a request to the load balancer's public address reached the server behind it; algorithm, health check, network and firewall changes applied in place. `Cloud.ReservedIp` (IPv6 only): created, assigned to the server, unassigned, deleted.
- `Cloud.Server`: a rescale from `AM1` to `AM2` in place (about 30 seconds), and a replacement through a create-only prop (new server created, old one deleted, deploy key and ownership marker intact). `Cloud.Volume`: moved from one server to another with its data. `Cloud.Snapshot`, `Cloud.ScheduledSnapshot`, `Cloud.VolumeSnapshot` and `Cloud.ScheduledVolumeSnapshot`: created, changed in place, deleted.
- `Cloud.ServerPool`: a pool of one warm `AM1` server, grown to two in place, deleted with its servers.
- `Cloud.KubernetesCluster`: create (ready in about 50 seconds), real requests to its API server with the kubeconfig (`/version`, nodes), rename, metadata and allowed CIDRs in place, drift repair, credential rotation (the old token stops working). `Cloud.KubernetesNodePool`: one `AM1` worker joined the cluster; scaled to two and back; deleted. `Cloud.KubernetesScheduledSnapshot`: created, changed, deleted.
- `Cloud.Otlp`: its lifecycle test.
- `Cloud.Website.Astro` (server-rendered pages, static assets, a redeploy with changed content) and `Cloud.Website.Vite` on a real server.

What the run showed that the descriptions didn't:

- A volume whose create fails on Better Stack's side stays listed as `failed` and can't be deleted (`409 volume_destroyed`). Fixed: `Cloud.Volume` treats it as gone.
- Kafka topics and users don't carry their cluster's id in the API's answers, so a `lookup` lost it. Fixed.
- After a Kubernetes credential rotation the cluster still reported the old rotation time. Fixed.
- Migrations could not reach a database created seconds earlier, because its public DNS name was not resolvable yet. Fixed: the migration connection falls back to the instance's IP address.
- Two Services on one port: the second deploy reported success because the first one answered `/health`. Fixed: the health check fails when another process holds the port. This fix is tested offline only; the run was stopped before it could be repeated live.
- A snapshot schedule takes its first snapshot within minutes of being created, not one period later. Those snapshots stay after the schedule is deleted and no resource of the stack deletes them. Documented on the schedule resources; not changed.
- Networks given to a Kubernetes cluster are dropped by the API while the cluster has no workers. Not fixed.

**Billing.** Better Stack bills Cloud resources per started hour up to a monthly cap. While a monthly-term resource is running, its line on the billing page shows the full month; after it is deleted the line settles to the hours used. In this run a MySQL and a ClickHouse instance that existed for 13 minutes showed a month each while they ran, and one hour each some minutes after they were deleted. Don't read a running resource's line as the charge. The pricing page shows annual-term prices by default; monthly-term prices are 20% higher.

## 2026-12-01: restores, replicas, more frameworks

A third run the same day, again with every resource deleted within half an hour:

- `Cloud.Postgres`: a snapshot restored into a new instance (the SDK operation `restorePostgresSnapshot`; the resource has no prop for it) with the pre-snapshot rows read back over a real connection; a rollback in place; a replica added and removed in place (the primary reported it `streaming`). The API gives a replica no public address of its own, so nothing read from it.
- `Cloud.MySQL`: a rescale `MY1` to `MY2` in place (about 40 seconds), and a snapshot restored into a new instance (the instance came up; its data was not read back).
- `Cloud.Valkey`: a snapshot restored into a new instance with the key read back, and a rescale `VK1` to `VK2` in place with the data intact.
- `Cloud.Kafka`: one message produced and consumed as a `Cloud.KafkaUser` over SASL/SCRAM and TLS; a topic outside the user's pattern was refused.
- `Cloud.KubernetesCluster`: a network attached while the cluster has a worker (the worker got an address on it), and the whole stack destroyed through the suite.
- `Cloud.Website`: `Nextjs`, `Nuxt`, `ReactRouter` and `TanStackStart`, each a starter app with a server-rendered route, an API route and static assets, and `Astro` again. Two sites on one port: the second deploy now fails, naming the process that holds the port, and leaves no unit behind.

What this run showed:

- A cluster's networks and firewalls are applied to its workers only: with no worker the API answers `202` and changes nothing, and it does not apply them later. Fixed: `Cloud.KubernetesCluster` fails with the typed `KubernetesClusterHasNoWorkers` instead of dropping them, and waits for the attachment when a worker exists.
- Adding a database replica returned before the replica existed. Fixed: the deploy waits for it. The wait was confirmed live for removal only.
- A new MySQL instance's port opens about 40 seconds after the instance reports `running`. Fixed: migrations retry a connection timeout for two minutes.
- The first credential rotation of a MySQL instance returns a password the server refuses after a few seconds (3 times out of 3); every later rotation worked (6 out of 6). Not ours to fix: rotate once more.
- Kafka applies a new user, its privileges and a new topic up to 1.5 minutes after the API answers.
- A restored instance comes up with public access off and without the stack's ownership marker.
- `Cloud.Website.SvelteKit` fails during the local build under Bun: Alchemy's `@alchemy.run/frontend-frameworks@2.0.0-beta.87` runs the SvelteKit build with the deploying runtime, and under Bun it writes no output. Run the deploy with Node until that is fixed upstream.
- `Cloud.Website.SolidStart`: the current starter's own Nitro plugin overwrites the build output and the unit crash-loops; remove it from `vite.config.ts` (see the resource's page). Not confirmed live.

## Known issue: children replaced after a failed parent update

When an update of a parent resource fails and the next deploy has the parent's configuration back at its previous values, Alchemy's planner (as of `2.0.0-beta.87`) finishes the parent's update but exposes none of its attributes at plan time, and this package then plans a **replacement** of every child that references the parent's id (a cluster's node pools and snapshot schedule, a database's users). It was seen live on a snapshot schedule. Until this is fixed, read the plan after a failed update before applying it, and prefer fixing the parent's configuration forward over reverting it.

## Not verified live

- Paying through the `PaymentRequired` link and the next deploy picking up the server that payment created.
- `Cloud.ObjectCache` and `Cloud.ObjectCacheBucket`: a create needs a real origin bucket (the API refuses a made-up one with `OriginCheckFailed`), which the test account doesn't have.
- Reading from a database replica; adding a replica with the new wait; ClickHouse restores; rescaling ClickHouse, Kafka or a load balancer; a second Kafka broker; reserved IPv4 addresses; a Kubernetes version upgrade.
- The container form of `Cloud.Service`, and the website frameworks `SvelteKit`, `SolidStart`, `Vocs`, `Waku`, `Vinext`, `Octane` and `Foldkit`: checked for their wiring only.
- Incidents, Telemetry and Errors cases gated behind a paid plan (escalation policies, extra on-call schedules, the catalog, paid integrations), and anything that would notify a person. Account resources are offline only.

## 2026-12-16: the bugs Better Stack reported fixed

After Better Stack fixed most of the bugs found on 2026-12-01, each one that can be provoked was tried again, against the package generated from the official API descriptions. Two `MY1` instances, three Kubernetes clusters with one `AM1` worker in two of them, and one `AM1` server were created and deleted within 20 minutes.

- **MySQL's first credential rotation: fixed.** On an instance that had never rotated, the new password and the previous one were both tried every few seconds for five minutes and never refused (phase `first-rotation`). On a second instance, four rotations in a row each returned a password that worked.
- **Networks and firewalls on a Kubernetes cluster without workers: fixed.** A network attached while the cluster has no worker stays, a worker added afterwards gets an address on it, and the network stays when the last worker goes. A cluster created with a network and a firewall keeps both, and a firewall detaches and attaches with no worker. `Cloud.KubernetesCluster` no longer refuses this, and the suite's phases `cluster`, `updated`, `pool`, `networks` and `pool-removed` passed again with that change.
- **`kubeconfig_rotated_at` after a rotation: fixed.** The cluster shows the new time at once.
- **SSH keys held by a destroyed server: fixed.** A key is refused while a running server has it and can be deleted one second after that server is deleted. Two keys left from 2026-12-01 were deleted too, one of them by destroying the stack that beta.1 had saved.
- **Deleting a volume whose create failed: not tried.** A failed create can't be provoked.

The live tests of the free Cloud resources passed as well (31 passed, 13 offline-only cases skipped). Servers with their Services and websites, Postgres, Valkey, ClickHouse, Kafka and load balancers were not run again.
