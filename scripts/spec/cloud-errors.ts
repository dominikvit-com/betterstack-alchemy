/**
 * Cloud's typed errors, read off the official document: every operation's error responses name the
 * `error.code` they answer ("... with the code `volume_attached`"). The document has no
 * machine-readable list, so this reads the descriptions and adds the one thing they can't say:
 * what kind of failure each code is ({@link CLOUD_CODE_CLASSES}).
 */
type Json = any;

const HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;

/**
 * What kind of failure each Cloud code is, beyond its status. Every code the document
 * names must be here (loading it fails otherwise), so a new code is classified on purpose:
 * - `transient`: the work is in progress / the zone is busy / the docs say to try again -- the
 *   SDK marks it retryable (`RetryableError`), so `Retry` and resources wait and try again.
 * - `gone`: the object is already deleted (`*_destroyed`) -- terminal; `NotFoundError` too, so a
 *   delete can treat it as done.
 * - `dependency`: refused because something still uses/holds it -- `DependencyViolationError`.
 * - `exists`: already in the requested state -- `AlreadyExistsError`.
 * - `quota`: a limit or quota -- `QuotaError`.
 * - `throttle`: rate limited -- retryable with throttling.
 * - `state`: the object's state doesn't allow it (terminal for this request) -- status category only.
 * - `invalid` / `auth` / `server`: status category only.
 */
export const CLOUD_CODE_CLASSES: Record<
  string,
  | "transient"
  | "gone"
  | "dependency"
  | "exists"
  | "quota"
  | "throttle"
  | "state"
  | "invalid"
  | "auth"
  | "server"
> = {
  "*_limit_reached": "quota",
  already_attached: "exists",
  already_in_rescue: "exists",
  bad_request: "invalid",
  capacity_unavailable: "transient",
  certificate_in_use: "dependency",
  clickhouse_busy: "transient",
  cluster_busy: "transient",
  cluster_not_ready: "transient",
  concurrent_create_limit: "transient",
  concurrent_rescale_limit: "transient",
  consumer_groups_unavailable: "transient",
  cross_az_timeout: "transient",
  cross_az_unavailable: "transient",
  default_user_undeletable: "dependency",
  disk_usage_critical: "state",
  does_not_fit: "invalid",
  firewall_limit_reached: "quota",
  forbidden: "auth",
  insufficient_host_capacity: "state",
  insufficient_storage_budget: "invalid",
  internal_error: "transient",
  invalid_engine_version: "invalid",
  invalid_range: "invalid",
  ip_already_assigned: "exists",
  ip_already_reserved: "exists",
  ip_is_primary: "dependency",
  ip_not_assigned: "state",
  ip_out_of_range: "invalid",
  kafka_busy: "transient",
  kafka_destroyed: "gone",
  kafka_unavailable: "state",
  kubernetes_managed: "dependency",
  last_bucket: "dependency",
  locked: "state",
  metrics_unavailable: "transient",
  mysql_busy: "transient",
  network_exhausted: "quota",
  no_capacity: "transient",
  no_credentials: "state",
  no_failover_target: "state",
  not_attached: "state",
  not_found: "state",
  not_in_rescue: "state",
  object_proxy_busy: "transient",
  object_proxy_destroyed: "gone",
  orchestration_failed: "transient",
  organization_restricted: "auth",
  origin_check_failed: "invalid",
  payment_required: "quota",
  placement_group_in_use: "dependency",
  pool_disabled: "state",
  pool_empty: "transient",
  postgres_busy: "transient",
  quota_exceeded: "quota",
  rate_limited: "throttle",
  read_only_token: "auth",
  reservation_in_use: "transient",
  server_busy: "transient",
  server_destroyed: "gone",
  server_not_rescalable: "state",
  server_not_rescuable: "state",
  server_not_restartable: "state",
  server_not_restorable: "state",
  server_not_running: "state",
  server_not_snapshottable: "state",
  server_not_startable: "state",
  server_not_stoppable: "state",
  server_pooled: "dependency",
  server_rescaling: "transient",
  server_snapshotting: "transient",
  snapshot_busy: "transient",
  snapshot_in_progress: "transient",
  snapshot_not_restorable: "state",
  ssh_key_in_use: "dependency",
  subdomain_unavailable: "transient",
  team_required: "invalid",
  type_deprecated: "invalid",
  unauthorized: "auth",
  user_limit_reached: "quota",
  validation_failed: "invalid",
  valkey_busy: "transient",
  valkey_destroyed: "gone",
  valkey_unavailable: "state",
  volume_attached: "dependency",
  volume_busy: "transient",
  volume_destroyed: "gone",
  volume_not_attached: "state",
  volume_snapshot_busy: "transient",
  volume_snapshot_not_restorable: "state",
};

/** Conditions the document describes for an operation's status without naming a code. */
const STATUS_CLASSES = [
  {
    code: "kubeconfig_not_ready",
    status: 409,
    operations: ["kubeconfig_kubernetes_cluster", "rotate_kubernetes_cluster_kubeconfig"],
    describedBy: /hasn't issued the (admin|new) token yet/,
    meaning:
      "The control plane hasn't issued the admin token yet (or the new one, after a rotation). Try again shortly; get the kubeconfig until it's ready rather than rotating again.",
  },
] as const;

/** Codes whose status alone the document describes: named by the API, never by the document. */
const UNNAMED_CODES = [
  { code: "bad_request", status: 400, meaning: "The body isn't valid JSON." },
  { code: "unauthorized", status: 401, meaning: "The API token is missing or invalid." },
] as const;

const CATEGORIES_OF_CLASS: Record<string, string[]> = {
  gone: ["NotFoundError"],
  dependency: ["DependencyViolationError"],
  exists: ["AlreadyExistsError"],
  quota: ["QuotaError"],
};

/** Codes every operation can answer: their classes are on the service, not on operations. */
const SERVICE_WIDE = new Set([
  "locked",
  "rate_limited",
  "not_found",
  "bad_request",
  "unauthorized",
]);

/** A code as the descriptions introduce one; what it catches must be classified. */
const NAMED = /codes? (?:is |of )?`([a-z][a-z0-9_]+)`|returns `([a-z]+_[a-z_]+)`/g;

/** Where the sentence that names the code doesn't say what it means. */
const FIXED_MEANINGS: Record<string, string> = {
  not_found: "We couldn't find the object, or something the request refers to.",
  payment_required:
    "The organization hasn't made its first payment yet, and the request creates a resource that bills. `payment.url` is where to pay; with a `payment.id`, paying finishes the request.",
  server_busy: "The server can't do this in its current status. Try again shortly.",
  server_rescaling: "The server is being rescaled. Try again when it's done.",
  server_snapshotting: "A snapshot of the server is being taken. Try again when it's done.",
  type_deprecated:
    "The server type is deprecated; `details.replacement` names the type to send instead.",
};

/** The sentence that names `code`, without its "with the code" part. */
const meaningOf = (description: string, code: string): string => {
  const fixed = FIXED_MEANINGS[code];
  if (fixed !== undefined) return fixed;
  const sentence =
    description.split(/(?<=\.)\s+(?=[A-Z])/).find((s) => s.includes(`\`${code}\``)) ?? description;
  const text = sentence
    .replace(/^(Or|And|Also) /, "")
    .replace(new RegExp(`,? with the codes? \`${code}\``), "")
    .trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** The `x-error-codes` of the Cloud document (see `addErrorCodes` in `scripts/sdk/convert.ts`). */
export const cloudErrorCodes = (doc: Json): Json[] => {
  const found = new Map<
    string,
    { statuses: Set<number>; operations: Set<string>; meanings: Map<string, number> }
  >();
  const unclassified = new Set<string>();
  const ops = new Map<string, Json>();
  for (const item of Object.values<Json>(doc.paths))
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (!op) continue;
      ops.set(op.operationId, op);
      for (const [status, response] of Object.entries<Json>(op.responses)) {
        if (!/^[45]/.test(status)) continue;
        const text: string = response.description ?? "";
        for (const m of text.matchAll(NAMED)) {
          const code = m[1] ?? m[2]!;
          if (!(code in CLOUD_CODE_CLASSES)) unclassified.add(`${code} (${op.operationId})`);
        }
        for (const [, code] of text.matchAll(/`([a-z][a-z0-9_]+)`/g)) {
          if (!(code! in CLOUD_CODE_CLASSES)) continue;
          const entry = found.get(code!) ?? {
            statuses: new Set(),
            operations: new Set(),
            meanings: new Map(),
          };
          entry.statuses.add(Number(status));
          entry.operations.add(op.operationId);
          const meaning = meaningOf(text, code!);
          entry.meanings.set(meaning, (entry.meanings.get(meaning) ?? 0) + 1);
          found.set(code!, entry);
        }
      }
    }
  if (unclassified.size > 0)
    throw new Error(
      `Cloud error codes without a CLOUD_CODE_CLASSES entry: ${[...unclassified].sort().join(", ")}`,
    );

  // Every refused value is `validation_failed`, though some 422s describe only the value: name it
  // on all of them, so a rejected request is one error everywhere.
  for (const [id, op] of ops)
    if (op.responses["422"]) found.get("validation_failed")!.operations.add(id);

  const entryOf = (code: string, rest: Json) => {
    const kind = CLOUD_CODE_CLASSES[code] ?? "transient";
    const categories = CATEGORIES_OF_CLASS[kind];
    return {
      code,
      match: "exact",
      ...rest,
      class: kind,
      ...(categories ? { categories } : {}),
      retryable: kind === "transient" || kind === "throttle",
      ...(kind === "throttle" ? { throttling: true } : {}),
    };
  };

  const entries: Json[] = [...found].map(([code, e]) =>
    entryOf(code, {
      status: e.statuses.size === 1 ? [...e.statuses][0] : null,
      // The most common wording, the shortest on a tie.
      meaning: [...e.meanings].sort(
        ([a, x], [b, y]) => y - x || a.length - b.length || (a < b ? -1 : 1),
      )[0]![0],
      ...(SERVICE_WIDE.has(code) ? {} : { operations: [...e.operations].sort() }),
    }),
  );
  for (const u of UNNAMED_CODES)
    if (!found.has(u.code)) entries.push(entryOf(u.code, { status: u.status, meaning: u.meaning }));
  for (const s of STATUS_CLASSES) {
    for (const id of s.operations)
      if (!s.describedBy.test(ops.get(id)?.responses?.[s.status]?.description ?? ""))
        throw new Error(`${s.code}: ${id}'s ${s.status} no longer says ${s.describedBy}`);
    entries.push({
      ...entryOf(s.code, { status: s.status, meaning: s.meaning, operations: [...s.operations] }),
      match: "status",
    });
  }
  entries.sort((a, b) => (a.code < b.code ? -1 : 1));
  // Last, so a code of its own (`firewall_limit_reached`) wins: what refuses one item too many on
  // an attach (the Terraform provider's `limitReached`).
  entries.push({
    ...entryOf("*_limit_reached", {
      status: 409,
      meaning:
        "There can be no more of these items (a resource allows one firewall, say): remove one before adding another.",
      operations: [...ops.keys()]
        .filter((id) => /^attach_(.+_)?(network|firewall)$/.test(id))
        .sort(),
    }),
    match: "suffix",
  });
  const missing = Object.keys(CLOUD_CODE_CLASSES).filter((c) => !entries.some((e) => e.code === c));
  if (missing.length > 0)
    throw new Error(
      `CLOUD_CODE_CLASSES lists codes the document no longer names: ${missing.join(", ")}`,
    );
  return entries;
};
