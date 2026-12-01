import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import { withoutOwner } from "../../src/internal/ownership.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: 120_000,
};
const offlineOnly = { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(!enabled.cloud);

// Cloud creates need a team. Live runs take it from the token; the offline mock's account is team `t1`.
const team = mode === "offline" ? { teamId: "t1" } : {};

/**
 * A throwaway self-signed certificate and key. Live, a real one made with
 * `openssl` at test time (nothing is kept on disk or in the repo); offline,
 * placeholders (the mock doesn't parse PEM).
 */
const selfSigned = (cn: string) =>
  Effect.sync(() => {
    if (mode === "offline") {
      return {
        certificate: `-----BEGIN CERTIFICATE-----\nMOCK-${cn}\n-----END CERTIFICATE-----\n`,
        privateKey: Redacted.make(
          `-----BEGIN PRIVATE KEY-----\nMOCK-${cn}\n-----END PRIVATE KEY-----\n`,
        ),
      };
    }
    const key = Bun.spawnSync([
      "openssl",
      "genpkey",
      "-algorithm",
      "EC",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
    ]);
    if (key.exitCode !== 0) throw new Error(`openssl genpkey failed: ${key.stderr.toString()}`);
    const cert = Bun.spawnSync(
      [
        "openssl",
        "req",
        "-x509",
        "-new",
        "-key",
        "/dev/stdin",
        "-days",
        "2",
        "-subj",
        `/CN=${cn}`,
        "-addext",
        `subjectAltName=DNS:${cn}`,
      ],
      { stdin: key.stdout },
    );
    if (cert.exitCode !== 0) throw new Error(`openssl req failed: ${cert.stderr.toString()}`);
    return {
      certificate: cert.stdout.toString(),
      privateKey: Redacted.make(key.stdout.toString()),
    };
  });

/** The live certificate, or `undefined` once it is gone. */
const getCertificate = (id: string) =>
  sdk(Cloud.getCertificate({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create, no-op, update, replace, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const certName = name("certificate");
      const pem = yield* selfSigned("alchemy-test-1.example.com");
      const props = {
        ...team,
        name: certName,
        certificateType: "uploaded",
        ...pem,
        metadata: { role: "test" },
      } as const;

      // Create
      const created = yield* stack.deploy(BetterStack.Cloud.Certificate("Cert", props));
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(certName);
      expect(created.certificateType).toEqual("uploaded");
      // The key is write-only: never in the attributes.
      expect("privateKey" in created).toEqual(false);
      const live = yield* getCertificate(created.id);
      expect(live?.name).toEqual(certName);
      expect(withoutOwner(live?.metadata)).toEqual({ role: "test" });
      if (mode === "live") {
        expect(live?.status).toEqual("issued");
        expect(live?.domainNames).toEqual(["alchemy-test-1.example.com"]);
      }

      // No-op redeploy: the key the API never returns causes no diff and no write
      const before = writes();
      yield* stack.deploy(BetterStack.Cloud.Certificate("Cert", props));
      expect(writes()).toEqual(before);

      // Update in place (name and metadata)
      const updated = yield* stack.deploy(
        BetterStack.Cloud.Certificate("Cert", {
          ...props,
          name: `${certName}-renamed`,
          metadata: { role: "ops" },
        }),
      );
      expect(updated.id).toEqual(created.id);
      expect((yield* getCertificate(created.id))?.name).toEqual(`${certName}-renamed`);
      expect(withoutOwner((yield* getCertificate(created.id))?.metadata)).toEqual({ role: "ops" });

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.Certificate);
      expect((yield* provider.list()).map((cert) => cert.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.name).toEqual(`${certName}-renamed`);
      expect((yield* provider.lookup!({ name: `${certName}-renamed` }))?.id).toEqual(created.id);

      // Replace via a create-only field: a renewed certificate and key
      const renewed = yield* selfSigned("alchemy-test-2.example.com");
      const replaced = yield* stack.deploy(
        BetterStack.Cloud.Certificate("Cert", {
          ...props,
          ...renewed,
          name: `${certName}-renamed`,
          metadata: { role: "ops" },
        }),
      );
      expect(replaced.id).not.toEqual(created.id);
      expect(yield* getCertificate(created.id)).toBeUndefined();
      expect((yield* getCertificate(replaced.id))?.certificate?.trim()).toEqual(
        renewed.certificate.trim(),
      );

      // Delete
      yield* stack.destroy();
      expect(yield* getCertificate(replaced.id)).toBeUndefined();
    }),
  options,
);

run(
  "a certificate deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const pem = yield* selfSigned("alchemy-test-oob.example.com");
      const props = { ...team, name: name("certificate-oob"), ...pem, metadata: { a: "1" } };
      const first = yield* stack.deploy(BetterStack.Cloud.Certificate("Oob", props));
      yield* sdk(Cloud.deleteCertificate({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Cloud.Certificate("Oob", { ...props, metadata: { a: "2" } }),
      );
      expect(again.id).not.toEqual(first.id);
      expect(withoutOwner((yield* getCertificate(again.id))?.metadata)).toEqual({ a: "2" });
      yield* stack.destroy();
      expect(yield* getCertificate(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloud)(
  "an existing certificate with the same name and type is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const certName = name("certificate-adopt");
      const pem = yield* selfSigned("alchemy-test-adopt.example.com");
      const outside = yield* sdk(
        Cloud.createCertificate({
          ...team,
          name: certName,
          certificateType: "uploaded",
          ...pem,
        } as Cloud.CreateCertificateRequest),
      );
      const id = String(outside.id);
      const adopted = yield* stack.deploy(
        BetterStack.Cloud.Certificate("Adopt", {
          ...team,
          name: certName,
          certificateType: "uploaded",
          ...pem,
          metadata: { owner: "stack" },
        }),
      );
      expect(adopted.id).toEqual(id);
      expect(withoutOwner((yield* getCertificate(id))?.metadata)).toEqual({ owner: "stack" });
      yield* stack.destroy();
      expect(yield* getCertificate(id)).toBeUndefined();
    }),
  options,
);

run(
  "a certificate that isn't PEM fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The manual spec can't express "PEM", so offline the mock is told to refuse it.
      if (mode === "offline") mock.failNext({ operationId: "create_certificate" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.Certificate("Bad", {
            ...team,
            certificateType: "uploaded",
            certificate: "not a certificate",
            privateKey: Redacted.make("not a key"),
          }),
        ),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "a managed certificate is created without waiting; a new private key replaces it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const mark = mock.mark();
      const managed = yield* stack.deploy(
        BetterStack.Cloud.Certificate("site", {
          ...team,
          name: "site",
          certificateType: "managed",
          domainNames: ["example.com", "www.example.com"],
          metadata: { env: "prod" },
        }),
      );
      expect(managed.certificateType).toEqual("managed");
      expect(managed.domainNames).toEqual(["example.com", "www.example.com"]);
      // One create, no polling for issuance.
      expect(
        mock.requests({ since: mark }).filter((r) => r.operationId === "get_certificate").length,
      ).toBeLessThan(2);

      // The documented upload example; then the key alone changes: replace.
      process.env.TLS_CERT_PEM = "-----BEGIN CERTIFICATE-----\nDOC\n-----END CERTIFICATE-----\n";
      process.env.TLS_KEY_PEM = "-----BEGIN PRIVATE KEY-----\nDOC\n-----END PRIVATE KEY-----\n";
      const first = yield* stack.deploy(
        Effect.gen(function* () {
          yield* BetterStack.Cloud.Certificate("site", {
            ...team,
            name: "site",
            certificateType: "managed",
            domainNames: ["example.com", "www.example.com"],
            metadata: { env: "prod" },
          });
          return yield* BetterStack.Cloud.Certificate("web", {
            ...team,
            certificateType: "uploaded",
            certificate: process.env.TLS_CERT_PEM ?? "",
            privateKey: Redacted.make(process.env.TLS_KEY_PEM ?? ""),
          });
        }),
      );
      const second = yield* stack.deploy(
        Effect.gen(function* () {
          yield* BetterStack.Cloud.Certificate("site", {
            ...team,
            name: "site",
            certificateType: "managed",
            domainNames: ["example.com", "www.example.com"],
            metadata: { env: "prod" },
          });
          return yield* BetterStack.Cloud.Certificate("web", {
            ...team,
            certificateType: "uploaded",
            certificate: process.env.TLS_CERT_PEM ?? "",
            privateKey: Redacted.make(
              "-----BEGIN PRIVATE KEY-----\nROTATED\n-----END PRIVATE KEY-----\n",
            ),
          });
        }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(yield* getCertificate(first.id)).toBeUndefined();
      // The key went to the API (revealed only on the wire), never into the attributes.
      const sent = mock
        .requests()
        .filter((r) => r.operationId === "create_certificate")
        .at(-1)?.body as Record<string, unknown> | undefined;
      expect(sent?.private_key).toEqual(
        "-----BEGIN PRIVATE KEY-----\nROTATED\n-----END PRIVATE KEY-----\n",
      );
      expect("privateKey" in second).toEqual(false);
      expect(JSON.stringify(second)).not.toContain("ROTATED");
      yield* stack.destroy();
      expect(yield* getCertificate(managed.id)).toBeUndefined();
    }),
  offlineOnly,
);

test.provider.skipIf(mode !== "offline")(
  "the documented examples plan as creates",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const plan = yield* stack.plan(
        Effect.gen(function* () {
          const cert = yield* BetterStack.Cloud.Certificate("web", {
            certificateType: "uploaded",
            certificate: process.env.TLS_CERT_PEM ?? "",
            privateKey: Redacted.make(process.env.TLS_KEY_PEM ?? ""),
          });
          yield* BetterStack.Cloud.Certificate("site", {
            name: "site",
            certificateType: "managed",
            domainNames: ["example.com", "www.example.com"],
            metadata: { env: "prod" },
          });
          return cert;
        }),
      );
      expect(Object.keys(plan.resources).sort()).toEqual(["site", "web"]);
      expect(new Set(Object.values(plan.resources).map((r) => r.action))).toEqual(
        new Set(["create"]),
      );
      // The JSDoc lookup example, type-checked only: a lookup resolves during a deploy
      // (see the list and lookup cases above), and this id doesn't exist.
      void BetterStack.Cloud.Certificate.lookup({ name: "site" });
    }),
  offlineOnly,
);
