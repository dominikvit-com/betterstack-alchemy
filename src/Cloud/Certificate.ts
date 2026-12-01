import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp, ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link Certificate}. */
export interface CertificateProps
  extends
    Omit<Cloud.CreateCertificateRequest, "teamId" | "availabilityZone" | "name">,
    TeamProp,
    ZoneProp {
  /** The certificate's name. Defaults to a unique name generated from the stack, stage and logical id. Changes in place. */
  name?: string;
}

/**
 * Attributes of {@link Certificate}. The private key is never among them:
 * the API never returns it, and the stack keeps only what was sent.
 */
export interface CertificateAttributes extends Omit<Cloud.Certificate, "id">, ZoneAttribute {
  /** The certificate's ID, a UUID. */
  id: string;
}

/** Props for {@link Certificate.lookup}: find a certificate this stack doesn't manage, by id or by name. */
export type CertificateLookup = (
  | {
      /** The certificate's ID. */
      id: string;
    }
  | {
      /** The certificate's name (the first certificate with it). */
      name: string;
    }
) & {
  /** Zone to look in, such as `us-west-2a`. Certificates work in every zone. Defaults to the credentials' zone. */
  availabilityZone?: string;
};

export type Certificate = Resource<
  "BetterStack.Cloud.Certificate",
  CertificateProps,
  CertificateAttributes,
  never,
  Providers,
  CertificateLookup
>;

/**
 * A TLS certificate for the `https` services of Better Stack Cloud load
 * balancers (a load balancer service's `certificateIds`). Either upload a
 * certificate and its key (`certificateType: "uploaded"`, the API's
 * default), or let Better Stack issue and renew one with Let's Encrypt
 * (`certificateType: "managed"` with `domainNames`, no wildcards). A
 * certificate works in every availability zone. Certificates are free.
 *
 * `name` and `metadata` change in place. `certificateType`, `domainNames`,
 * `certificate`, `privateKey`, `teamId` and `availabilityZone` replace the
 * certificate (the new one is created before the old one is deleted, so a
 * load balancer can move over). `privateKey` is write-only: the API never
 * returns it, so it is compared against the previous config, never
 * against the live object, and it is not in the attributes. Pass it as
 * `Redacted` so it stays out of logs and plans. Removing `metadata` keeps
 * the tags; set `metadata: {}` to clear them.
 *
 * Creating a managed certificate does not wait for it to be issued:
 * issuing needs the domains to point at your load balancer, so it starts
 * `pending` and becomes `issued` once Let's Encrypt validates the domains
 * (`failed` with a `statusMessage` otherwise; Better Stack retries daily).
 * An uploaded certificate is `issued` right away.
 *
 * @see https://betterstack.com/docs/cloud/load-balancers/
 * **Ownership.** Every object the stack creates carries an `alchemy` entry in its
 * `metadata` (`<stack>/<stage>/<resource id>#<instance>`), added on every write and left out of
 * the attributes and of diffs; your own keys are untouched (it takes one of the 10
 * slots). A deploy that lost track of an object it created (a create that failed or
 * was interrupted after the API accepted it) finds it by that marker and converges
 * it instead of creating another; `list` (and so `alchemy nuke`) returns only
 * Alchemy-created objects; an object that matches but carries no marker of this
 * resource is taken over only with `--adopt`.
 *
 * @see https://betterstack.com/docs/cloud/api/certificates/create-certificate/
 *
 * ### Uploading a certificate
 * **Example:** PEM chain and key from the environment
 * ```typescript
 * const cert = yield* BetterStack.Cloud.Certificate("web", {
 *   certificateType: "uploaded",
 *   certificate: process.env.TLS_CERT_PEM ?? "",
 *   privateKey: Redacted.make(process.env.TLS_KEY_PEM ?? ""),
 * });
 * ```
 *
 * ### Issuing with Let's Encrypt
 * **Example:** A managed certificate for two domains
 * ```typescript
 * yield* BetterStack.Cloud.Certificate("site", {
 *   name: "site",
 *   certificateType: "managed",
 *   domainNames: ["example.com", "www.example.com"],
 *   metadata: { env: "prod" },
 * });
 * ```
 *
 * ### Looking up an existing certificate
 * **Example:** Reference a certificate by name
 * ```typescript
 * const existing = BetterStack.Cloud.Certificate.lookup({ name: "site" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const Certificate = Resource<Certificate>("BetterStack.Cloud.Certificate");

export const CertificateProvider = () =>
  crud(Certificate, {
    ops: {
      create: Cloud.createCertificate,
      read: Cloud.getCertificate,
      update: Cloud.updateCertificate,
      delete: Cloud.deleteCertificate,
      list: Cloud.listCertificate,
    },
    key: (certificate) => ({ id: certificate.id }),
    // Ownership: an `alchemy` marker in `metadata` (see the Ownership note in the JSDoc).
    owner: { metadata: "metadata" },
    // The spec leaves the wire type of `id` open (`unknown`); attributes carry it as a string.
    toAttributes: (certificate) => ({ ...certificate, id: String(certificate.id) }),
    physicalName: { prop: "name" },
    // Names aren't unique: adopt only a certificate with the same explicit name and type.
    adoptBy: {
      match: (props) =>
        props.name === undefined
          ? undefined
          : (certificate) =>
              certificate.name === props.name &&
              certificate.certificateType === (props.certificateType ?? "uploaded"),
    },
    lookup: {
      match: (lookup, certificate) =>
        "id" in lookup ? String(certificate.id) === lookup.id : certificate.name === lookup.name,
    },
    stables: ["id", "teamId", "availabilityZone", "certificateType", "createdAt"],
  });
