// Adapted from @alchemy.run/hetzner@2.0.0-beta.87 (Apache-2.0), src/Ssh.ts; modified.
/**
 * SSH into Better Stack Cloud servers: `exec` and `scp` with a server's
 * Alchemy-managed deploy key, through the system `ssh`/`scp` binaries (no
 * npm SSH library, like `@alchemy.run/hetzner`'s `Ssh.ts` this is ported
 * from). `Cloud.Server` uses it to prove a new server is reachable;
 * `Cloud.Service` uses it to copy and run code.
 */
import * as Binding from "alchemy/Binding";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { Server } from "./Server.ts";

/**
 * An `ssh`/`scp` invocation failed: it could not start, could not connect, or
 * exited non-zero. `reason: "host-key-mismatch"` means the server did not
 * present the host key pinned for it (see {@link Ssh} "Host keys"): nothing
 * was sent to it.
 */
export class SshError extends Data.TaggedError("SshError")<{
  message: string;
  host?: string;
  command?: string;
  code?: number;
  stderr?: string;
  reason?: "host-key-mismatch";
}> {}

/**
 * A string as ONE shell word: single-quoted, `'` written as `'\''`. Unlike
 * double quotes (`JSON.stringify`), nothing inside expands (`$(…)`, backticks,
 * `$VAR`).
 */
export const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** An OpenSSH public key line we can pin: `ssh-ed25519 <base64> [comment]`. */
const HOST_KEY = /^(ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa) ([A-Za-z0-9+/]+={0,3})(?: .*)?$/;

/** `<type> <base64>` of a public key line, without its comment; `undefined` when unusable. */
export const hostKeyOf = (line: string | undefined): string | undefined => {
  const match = line === undefined ? null : HOST_KEY.exec(line.trim());
  return match === null ? undefined : `${match[1]} ${match[2]}`;
};

/** What `exec` returns for a command that exited 0. */
export interface SshExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** Overrides for {@link Ssh} / {@link sshClientForServer}. */
export interface SshOptions {
  /** SSH user. @default the server's `sshUser` (`"root"`) */
  user?: string;
  /** OpenSSH private key. Defaults to the server's deploy key (`privateKey`). */
  privateKey?: string | Redacted.Redacted<string>;
  /** Address to connect to. Defaults to the server's `sshHost`. */
  host?: string;
  /**
   * The host key to require (`ssh-ed25519 AAAA…`). Defaults to the server's
   * `hostPublicKey`; without one the session trusts the key it is first
   * shown (and logs that it did).
   */
  hostKey?: string;
}

/** Platform services `ssh`/`scp` need: every one is a stack service. */
export type SshServices =
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom;

/** An open SSH session. */
export interface SshClient {
  /** Run a command; fails with {@link SshError} on a non-zero exit. */
  exec: (command: string) => Effect.Effect<SshExecResult, SshError, SshServices>;
  /**
   * Copy a local file (path) or bytes to `remote`, creating its directory.
   * With `mode` (bytes only), the copy is created with that mode — staged
   * locally with it and sent with `scp -p` — so a secret file is never
   * readable by others on the server, not even for a moment.
   */
  scp: (
    local: string | Uint8Array<ArrayBufferLike>,
    remote: string,
    options?: { readonly mode?: number },
  ) => Effect.Effect<void, SshError, SshServices>;
}

/** An {@link SshClient} plus `close`, which removes the temporary key file. */
export interface SshSession extends SshClient {
  close: Effect.Effect<void, never, SshServices>;
  /**
   * The server's host key this session verified (`<type> <base64>`): the
   * pinned one, or — for a session opened without one — the key it learned
   * on first use. `undefined` before the first successful command.
   */
  hostKey?: Effect.Effect<string | undefined, never, SshServices>;
}

/**
 * SSH exec/scp against a `Cloud.Server`. Uses the server's Alchemy-managed
 * deploy key (installed when the server was created) and `root`, unless
 * `privateKey` / `user` are passed.
 *
 * ### Host keys
 * Every connection checks the server's host key against a `known_hosts`
 * written for that session only, never `~/.ssh/known_hosts` and never
 * `StrictHostKeyChecking=no`:
 *
 * - **pinned** — the server's `hostPublicKey` (Alchemy generated the pair
 *   and installed it at first boot, or recorded it at the first login):
 *   `StrictHostKeyChecking=yes`; any other key is refused with `SshError`
 *   `reason: "host-key-mismatch"` before a command or a file is sent;
 * - **none known** (`bootstrap: false`, looked-up servers, servers created
 *   before pinning) — trust on first use for that session
 *   (`accept-new`), logged as a warning; pass `hostKey` to pin one.
 *
 * Connections drop after a minute without an answer (`ServerAliveInterval`).
 *
 * ### Remote access
 * **Example:** Exec a command
 * ```typescript
 * const ssh = yield* BetterStack.Cloud.Ssh(server);
 * const { stdout } = yield* ssh.exec("uname -a");
 * ```
 *
 * **Example:** Copy a file
 * ```typescript
 * const ssh = yield* BetterStack.Cloud.Ssh(server);
 * yield* ssh.scp("/tmp/app.zip", "/opt/app/bundle.zip");
 * ```
 *
 * @see https://betterstack.com/docs/cloud/servers/
 * @see https://man.openbsd.org/ssh_config
 *
 * @binding
 * @product Cloud
 */
export interface Ssh extends Binding.Service<
  Ssh,
  "BetterStack.Cloud.Ssh",
  (
    server: Server | SshServerLike,
    options?: SshOptions,
  ) => Effect.Effect<SshClient, SshError, SshServices | Scope.Scope>
> {}

export const Ssh = Binding.Service<Ssh>("BetterStack.Cloud.Ssh");

/** What SSH needs from a server: a `Cloud.Server`'s resolved attributes satisfy it. */
export interface SshServerLike {
  readonly LogicalId?: string;
  readonly sshHost?: string | undefined;
  readonly ipv4?: string | undefined;
  readonly ipv6?: string | undefined;
  readonly sshUser?: string | undefined;
  readonly privateKey?: string | Redacted.Redacted<string> | undefined;
}

/** The address and credentials of one SSH login. */
export interface SshTarget {
  readonly host: string;
  readonly privateKey: Redacted.Redacted<string>;
  readonly user?: string | undefined;
  /** The host key to require (`<type> <base64>`); `undefined`: trust on first use. */
  readonly hostKey?: string | undefined;
}

/**
 * How `Cloud.Server` checks that a server answers SSH: one attempt, fails
 * when it doesn't. Resolves to the host key the login verified (learned on
 * first use when the target pins none), when it knows it.
 */
export type SshProbe = (target: SshTarget) => Effect.Effect<string | void, SshError>;

/** The `ssh` / `scp` executables (default: from `PATH`). Tests point them at fakes. */
export const SshBinaries = Context.Reference<{ readonly ssh: string; readonly scp: string }>(
  "betterstack-alchemy/Cloud/SshBinaries",
  { defaultValue: () => ({ ssh: "ssh", scp: "scp" }) },
);

/**
 * Replace the SSH readiness probe `Cloud.Server` runs after a create or a
 * rescale (default `undefined`: run `ssh … true` with the deploy key). Read
 * once, when the provider layer is built. Offline tests provide a fake one
 * (the mock's addresses are not real); a deployer behind a bastion can
 * provide its own.
 */
export const SshReadiness = Context.Reference<SshProbe | undefined>(
  "betterstack-alchemy/Cloud/SshReadiness",
  { defaultValue: () => undefined },
);

/** How `Cloud.Service` opens an SSH session: the default runs `ssh`/`scp` ({@link openSshClient}). */
export type SshConnect = (target: SshTarget) => Effect.Effect<SshSession, SshError>;

/**
 * Replace how `Cloud.Service` opens its SSH session (default `undefined`:
 * {@link openSshClient} with the system `ssh`/`scp`). Read once, when the
 * provider layer is built. Offline tests provide a recording fake session
 * that answers `exec`/`scp` without a machine; a deployer behind a bastion
 * can provide its own transport.
 */
export const SshConnector = Context.Reference<SshConnect | undefined>(
  "betterstack-alchemy/Cloud/SshConnector",
  { defaultValue: () => undefined },
);

const reveal = (value: unknown): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  if (Redacted.isRedacted(value)) {
    const inner = Redacted.value(value);
    return typeof inner === "string" ? inner : undefined;
  }
  return undefined;
};

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/**
 * The client options of every connection. The host key is ALWAYS checked
 * against a per-session `known_hosts` (never `~/.ssh/known_hosts`, never
 * `StrictHostKeyChecking=no`): `yes` when a key is pinned, `accept-new`
 * (trust on first use) when none is known. Dead connections are dropped
 * after a minute (`ServerAlive*`).
 */
export const sshArgs = (input: {
  readonly keyPath: string;
  readonly knownHosts: string;
  readonly pinned: string | undefined;
}): string[] => [
  "-i",
  input.keyPath,
  "-o",
  `StrictHostKeyChecking=${input.pinned !== undefined ? "yes" : "accept-new"}`,
  "-o",
  `UserKnownHostsFile=${input.knownHosts}`,
  "-o",
  "GlobalKnownHostsFile=/dev/null",
  "-o",
  "HashKnownHosts=no",
  "-o",
  `HostKeyAlgorithms=${input.pinned?.split(" ")[0] ?? "ssh-ed25519"}`,
  "-o",
  "IdentitiesOnly=yes",
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=10",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=4",
  "-o",
  "LogLevel=ERROR",
];

/** ssh's own words for a host key that doesn't match `known_hosts` (exit 255). */
const HOST_KEY_FAILURE =
  /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|No [A-Z0-9-]+ host key is known/i;

const runCommand = Effect.fn(function* (input: {
  bin: string;
  args: string[];
  host: string;
  command?: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const result = yield* ChildProcess.make(input.bin, input.args, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: false,
  }).pipe(
    (command) => spawner.spawn(command),
    Effect.flatMap((child) =>
      Effect.all(
        {
          exitCode: child.exitCode,
          stdout: child.stdout.pipe(Stream.decodeText, Stream.mkString),
          stderr: child.stderr.pipe(Stream.decodeText, Stream.mkString),
        },
        { concurrency: "unbounded" },
      ),
    ),
    Effect.scoped,
    Effect.mapError(
      (error) =>
        new SshError({
          message: `ssh spawn failed: ${String(error)}`,
          host: input.host,
          command: input.command,
        }),
    ),
  );
  return { code: Number(result.exitCode), stdout: result.stdout, stderr: result.stderr };
});

/**
 * Open an SSH session against `host` with `privateKey` (OpenSSH format).
 * Writes the key to a temporary file (mode 0600) for `ssh`/`scp`; `close`
 * removes it.
 */
export const openSshClient = Effect.fn(function* (input: {
  host: string;
  privateKey: string | Redacted.Redacted<string>;
  user?: string | undefined;
  hostKey?: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const bins = yield* SshBinaries;
  const pinned = hostKeyOf(input.hostKey);
  if (input.hostKey !== undefined && pinned === undefined) {
    return yield* new SshError({
      message: `the host key pinned for ${input.host} is not an OpenSSH public key line`,
      host: input.host,
    });
  }
  const user = input.user ?? "root";
  const dest = `${user}@${input.host}`;
  // scp needs brackets around an IPv6 address.
  const scpDest = input.host.includes(":") ? `${user}@[${input.host}]` : dest;
  const toSshError = (error: unknown) =>
    error instanceof SshError
      ? error
      : new SshError({ message: `ssh failed: ${String(error)}`, host: input.host });
  const dir = yield* fs
    .makeTempDirectory({ prefix: "alchemy-betterstack-ssh-" })
    .pipe(Effect.mapError(toSshError));
  const keyPath = path.join(dir, "id");
  yield* fs
    .writeFileString(keyPath, reveal(input.privateKey) ?? "")
    .pipe(Effect.mapError(toSshError));
  yield* fs.chmod(keyPath, 0o600).pipe(Effect.mapError(toSshError));
  const knownHosts = path.join(dir, "known_hosts");
  yield* fs
    .writeFileString(knownHosts, pinned !== undefined ? `${input.host} ${pinned}\n` : "")
    .pipe(Effect.mapError(toSshError));
  const args = sshArgs({ keyPath, knownHosts, pinned });

  const close = fs.remove(dir, { recursive: true }).pipe(Effect.ignore);

  /** The key `known_hosts` holds now: the pinned one, or the one learned on first use. */
  const hostKey = fs.readFileString(knownHosts).pipe(
    Effect.map((text) => {
      const line = text.split("\n").find((l) => l.trim().length > 0);
      return hostKeyOf(line?.trim().split(/\s+/).slice(1).join(" "));
    }),
    Effect.orElseSucceed(() => undefined),
  );

  const failure = (result: { code: number; stderr: string; stdout: string }, command: string) =>
    HOST_KEY_FAILURE.test(result.stderr)
      ? new SshError({
          message: `${input.host} did not present the host key pinned for it (${pinned ?? "none"}): refusing to connect. If the server was rebuilt or its host key rotated on purpose, replace the Cloud.Server; otherwise someone may be intercepting the connection.`,
          host: input.host,
          command,
          code: result.code,
          stderr: result.stderr,
          reason: "host-key-mismatch",
        })
      : undefined;

  const exec = (command: string) =>
    runCommand({
      bin: bins.ssh,
      args: [...args, dest, command],
      host: input.host,
      command,
    }).pipe(
      Effect.flatMap((result) =>
        result.code === 0
          ? Effect.succeed(result)
          : Effect.fail(
              failure(result, command) ??
                new SshError({
                  message: `ssh exited ${result.code}: ${
                    [result.stderr, result.stdout]
                      .map((s) => s.trim())
                      .filter((s) => s.length > 0)
                      .join("\n") || "no output"
                  }`,
                  host: input.host,
                  command,
                  code: result.code,
                  stderr: result.stderr,
                }),
            ),
      ),
    );

  const scp = (
    local: string | Uint8Array<ArrayBufferLike>,
    remote: string,
    options?: { readonly mode?: number },
  ) =>
    Effect.gen(function* () {
      let localPath: string;
      let staged: string | undefined;
      if (typeof local === "string") {
        localPath = local;
      } else {
        const stamp = yield* random.uuidV4();
        staged = path.join(dir, `payload-${stamp}`);
        yield* fs.writeFile(staged, local, { mode: options?.mode ?? 0o644 });
        if (options?.mode !== undefined) yield* fs.chmod(staged, options.mode);
        localPath = staged;
      }
      const slash = remote.lastIndexOf("/");
      if (slash > 0) yield* exec(`mkdir -p ${shellQuote(remote.slice(0, slash))}`);
      const result = yield* runCommand({
        bin: bins.scp,
        args: [
          ...args,
          // `-p`: the remote file takes the staged file's mode, also when it already exists.
          ...(options?.mode !== undefined && staged !== undefined ? ["-p"] : []),
          localPath,
          `${scpDest}:${remote}`,
        ],
        host: input.host,
        command: `scp ${localPath} ${remote}`,
      });
      if (staged !== undefined) yield* fs.remove(staged, { force: true }).pipe(Effect.ignore);
      if (result.code !== 0) {
        const mismatch = failure(result, `scp ${remote}`);
        if (mismatch !== undefined) return yield* mismatch;
        return yield* new SshError({
          message: `scp exited ${result.code}`,
          host: input.host,
          command: `scp ${remote}`,
          code: result.code,
          stderr: result.stderr,
        });
      }
    }).pipe(Effect.mapError(toSshError));

  return { exec, scp, close, hostKey } satisfies SshSession;
});

/** The address `ssh` connects to for a server's attributes: `sshHost`, else `ipv4`, else `ipv6`. */
export const sshHostOf = (server: unknown): string | undefined => {
  if (server === null || typeof server !== "object") return undefined;
  const rec = server as { sshHost?: unknown; ipv4?: unknown; ipv6?: unknown };
  return text(rec.sshHost) ?? text(rec.ipv4) ?? text(rec.ipv6);
};

/**
 * Open an SSH session against a `Cloud.Server` (the resource, or its resolved attributes) with its
 * deploy key, unless `options` override the key, user or host. Call
 * `close` when done (or use {@link Ssh}, which does it with the scope).
 */
export const sshClientForServer = Effect.fn(function* (
  server: Server | SshServerLike,
  options?: SshOptions,
) {
  const attrs = server as unknown as {
    LogicalId?: string;
    privateKey?: unknown;
    sshUser?: unknown;
    hostPublicKey?: unknown;
  };
  const label = attrs.LogicalId ?? "server";
  const host = options?.host ?? sshHostOf(server);
  if (host === undefined) {
    return yield* new SshError({ message: `Server '${label}' has no public address to SSH to` });
  }
  const privateKey = reveal(options?.privateKey) ?? reveal(attrs.privateKey);
  if (privateKey === undefined) {
    return yield* new SshError({
      message: `Server '${label}' has no deploy SSH private key (created with bootstrap: false, or looked up)`,
      host,
    });
  }
  const hostKey = options?.hostKey ?? text(attrs.hostPublicKey);
  if (hostKey === undefined) {
    yield* Effect.logWarning(
      `Server '${label}' (${host}) has no pinned host key: trusting the key it presents on first use`,
    );
  }
  return yield* openSshClient({
    host,
    privateKey,
    user: options?.user ?? text(attrs.sshUser),
    hostKey,
  });
});

/**
 * One SSH readiness attempt: log in with the key and run `true`. Fails with
 * {@link SshError} when the server does not answer or refuses the key.
 */
export const probeSsh = (
  target: SshTarget,
): Effect.Effect<string | undefined, SshError, SshServices> =>
  Effect.acquireUseRelease(
    openSshClient({
      host: target.host,
      privateKey: target.privateKey,
      user: target.user,
      hostKey: target.hostKey,
    }),
    (session) => session.exec("true").pipe(Effect.andThen(session.hostKey)),
    (session) => session.close,
  );

/** The {@link Ssh} binding: sessions close with the caller's scope. */
export const SshLive = Layer.succeed(Ssh, (server: Server | SshServerLike, options?: SshOptions) =>
  Effect.acquireRelease(sshClientForServer(server, options), (session) => session.close).pipe(
    Effect.map(({ exec, scp }): SshClient => ({ exec, scp })),
  ),
);
