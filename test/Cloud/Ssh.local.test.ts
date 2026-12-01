/**
 * `Cloud.Ssh` host-key pinning, through the REAL `openSshClient` (argument
 * building, the per-session `known_hosts`, error mapping) with fake `ssh` /
 * `scp` executables that behave like OpenSSH's host-key check
 * (`StrictHostKeyChecking=yes` refuses an unknown or changed key with "Host
 * key verification failed." and exit 255; `accept-new` records an unknown
 * one), plus `ssh -G` with the real client to prove the options parse.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "@alchemy.run/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";

const options = { tags: ["provider:betterstack:cloud", "local"], timeout: 30_000 };

const KEY_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKTuL0S2HntAcPP0bkwM17XWpQq5Wmj1zdOoArNW49KI";
const KEY_B = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEF0uIiLF54lpavoiG7O95cChLJ80vbi0Nh08Kf3+G/a";

/** A fake `ssh`: OpenSSH's host-key decision, then the command (logged) instead of a login. */
const FAKE_SSH = `#!/bin/bash
known=""; strict=""; preserve=0; args=()
while [ $# -gt 0 ]; do
  case "$1" in
    -i) shift ;;
    -p) preserve=1 ;;
    -o) case "$2" in UserKnownHostsFile=*) known="\${2#UserKnownHostsFile=}" ;; StrictHostKeyChecking=*) strict="\${2#StrictHostKeyChecking=}" ;; esac; shift ;;
    *) args+=("$1") ;;
  esac
  shift
done
if [ "\${#args[@]}" -eq 2 ] && [[ "\${args[1]}" == *:* ]]; then
  # scp <local> <user@host:remote>: record the mode the copy would be created with.
  src="\${args[0]}"; dest="\${args[1]}"
  perm="$(stat -f %Lp "$src" 2>/dev/null || stat -c %a "$src")"
  mode="scp perm=$perm preserve=$preserve to=\${dest#*:}"
else
  dest="\${args[0]}"; mode=""
fi
host="\${dest#*@}"; host="\${host%%:*}"; host="\${host#[}"; host="\${host%]}"
here="$(dirname "$0")"
presented="$(cat "$here/server_key")"
line="$(grep -F "$host " "$known" | head -1)"
if [ "$strict" = "no" ]; then
  : # OpenSSH with StrictHostKeyChecking=no connects whatever the key
elif [ -n "$line" ]; then
  have="$(echo "$line" | cut -d' ' -f2-3)"
  if [ "$have" != "$presented" ]; then
    echo "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@" >&2
    echo "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @" >&2
    echo "Host key verification failed." >&2
    exit 255
  fi
elif [ "$strict" = "accept-new" ]; then
  echo "$host $presented" >> "$known"
else
  echo "No ED25519 host key is known for $host and you have requested strict checking." >&2
  echo "Host key verification failed." >&2
  exit 255
fi
if [ -n "$mode" ]; then echo "$mode" >> "$here/log"; else echo "\${args[*]:1}" >> "$here/log"; fi
exit 0
`;

const fakeBins = (presented: string) => {
  const dir = mkdtempSync(join(tmpdir(), "alchemy-fake-ssh-"));
  writeFileSync(join(dir, "server_key"), presented);
  const ssh = join(dir, "ssh");
  writeFileSync(ssh, FAKE_SSH);
  chmodSync(ssh, 0o755);
  const log = join(dir, "log");
  writeFileSync(log, "");
  return { dir, ssh, log };
};

/** Run `effect` with the fake binaries and a fake server presenting `presented`. */
const withFake = <A, E>(
  presented: string,
  body: (bins: ReturnType<typeof fakeBins>) => Effect.Effect<A, E, any>,
) =>
  Effect.gen(function* () {
    const bins = fakeBins(presented);
    return yield* body(bins).pipe(
      Effect.provideService(BetterStack.Cloud.SshBinaries, { ssh: bins.ssh, scp: bins.ssh }),
      Effect.provide(SecureRandom.layerWebCrypto),
      Effect.provide(NodeServices.layer),
    );
  });

const session = (hostKey: string | undefined) =>
  BetterStack.Cloud.openSshClient({
    host: "203.0.113.7",
    privateKey: Redacted.make(
      "-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n",
    ),
    hostKey,
  });

it.live(
  "a pinned host key: the matching server is reached, a changed key is refused before any command runs",
  () =>
    Effect.gen(function* () {
      // The server presents the pinned key: the command runs.
      const ok = yield* withFake(KEY_A, (bins) =>
        Effect.gen(function* () {
          const ssh = yield* session(`${KEY_A} alchemy-host`);
          yield* ssh.exec("echo deployed");
          const key = yield* ssh.hostKey!;
          yield* ssh.close;
          return { key, log: readFileSync(bins.log, "utf8") };
        }),
      );
      expect(ok.key).toEqual(KEY_A);
      expect(ok.log).toContain("echo deployed");

      // The server presents ANOTHER key (rebuilt, or someone in the middle): refused, typed.
      const refused = yield* withFake(KEY_B, (bins) =>
        Effect.gen(function* () {
          const ssh = yield* session(KEY_A);
          const error = yield* Effect.flip(ssh.exec("cat /opt/app/env"));
          const scpError = yield* Effect.flip(
            ssh.scp(new TextEncoder().encode("SECRET=1"), "/opt/app/env"),
          );
          yield* ssh.close;
          return { error, scpError, log: readFileSync(bins.log, "utf8") };
        }),
      );
      expect(refused.error._tag).toEqual("SshError");
      expect(refused.error.reason).toEqual("host-key-mismatch");
      expect(refused.error.message).toContain("did not present the host key pinned for it");
      expect(refused.scpError.reason).toEqual("host-key-mismatch");
      // Nothing reached the impostor.
      expect(refused.log).toEqual("");
    }),
  options,
);

it.live(
  "no pinned key: trust on first use, the learned key is reported (and a malformed pin is refused)",
  () =>
    Effect.gen(function* () {
      const learned = yield* withFake(KEY_B, () =>
        Effect.gen(function* () {
          const ssh = yield* session(undefined);
          yield* ssh.exec("true");
          const key = yield* ssh.hostKey!;
          yield* ssh.close;
          return key;
        }),
      );
      expect(learned).toEqual(KEY_B);
      const bad = yield* withFake(KEY_A, () => Effect.flip(session("not a key")));
      expect(bad._tag).toEqual("SshError");
      expect(bad.message).toContain("not an OpenSSH public key line");
    }),
  options,
);

it.live(
  "probeSsh reports the key it verified; the arguments parse with the real ssh client",
  () =>
    Effect.gen(function* () {
      const key = yield* withFake(KEY_A, () =>
        BetterStack.Cloud.probeSsh({
          host: "203.0.113.8",
          privateKey: Redacted.make("k"),
          hostKey: undefined,
        }),
      );
      expect(key).toEqual(KEY_A);
      const args = BetterStack.Cloud.sshArgs({
        keyPath: "/nonexistent/id",
        knownHosts: "/nonexistent/known_hosts",
        pinned: KEY_A,
      });
      expect(args).toContain("StrictHostKeyChecking=yes");
      expect(args).not.toContain("StrictHostKeyChecking=no");
      expect(args).not.toContain("UserKnownHostsFile=/dev/null");
      const real = spawnSync("ssh", ["-G", ...args, "root@203.0.113.9"], { encoding: "utf8" });
      if (real.error === undefined) {
        expect(real.status).toEqual(0);
        expect(real.stdout).toContain("stricthostkeychecking true");
        expect(real.stdout).toContain("hostkeyalgorithms ssh-ed25519");
        expect(real.stdout).toContain("serveraliveinterval 15");
      }
      expect(existsSync("/nonexistent/known_hosts")).toBe(false);
    }),
  options,
);

it.live(
  "shellQuote makes one inert shell word of anything",
  () =>
    Effect.sync(() => {
      for (const value of [
        "plain",
        "a b",
        "it's",
        "$(touch /tmp/x)",
        "`id`",
        'say "hi"',
        "line\nbreak",
      ]) {
        const result = spawnSync(
          "bash",
          ["-c", `printf '%s' ${BetterStack.Cloud.shellQuote(value)}`],
          {
            encoding: "utf8",
          },
        );
        expect(result.stdout).toEqual(value);
      }
    }),
  options,
);

it.live(
  "a secret file is created 0600 on the server: staged with that mode and sent with scp -p (finding Y11)",
  () =>
    Effect.gen(function* () {
      const log = yield* withFake(KEY_A, (bins) =>
        Effect.gen(function* () {
          const ssh = yield* session(KEY_A);
          yield* ssh.scp(new TextEncoder().encode("SECRET=1\n"), "/opt/app/env", { mode: 0o600 });
          yield* ssh.scp(new TextEncoder().encode("[Unit]\n"), "/etc/systemd/system/app.service");
          yield* ssh.close;
          return readFileSync(bins.log, "utf8");
        }),
      );
      expect(log).toContain("scp perm=600 preserve=1 to=/opt/app/env");
      expect(log).toContain("scp perm=644 preserve=0 to=/etc/systemd/system/app.service");
    }),
  options,
);
