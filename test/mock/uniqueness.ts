/**
 * Unique names, as the API descriptions state them (each rule quotes its
 * sentence). A create, or an update that changes the member, that reuses a
 * value another object in the scope holds answers the API's 422 on that
 * member. Objects still being deleted hold their name until they are gone;
 * the statuses listed in `except` release it (a destroyed server).
 */

export interface UniqueRule {
  /** The API's operationId resource (the mock's store). */
  readonly resource: string;
  readonly api: "cloud" | "account" | "incidents";
  readonly field: string;
  /**
   * Where the value must be unique: the whole organization (every zone), the
   * team, the parent (the path's parent id), or all of Better Stack.
   */
  readonly scope: "organization" | "team" | "parent" | "global";
  readonly ignoreCase?: boolean;
  /** Statuses whose objects no longer hold the value. */
  readonly except?: readonly string[];
  /** The description sentence the rule implements. */
  readonly source: string;
}

export const UNIQUE: readonly UniqueRule[] = [
  {
    api: "cloud",
    resource: "firewall",
    field: "name",
    scope: "organization",
    source: "The firewall's name, unique in your organization.",
  },
  {
    api: "cloud",
    resource: "kafka",
    field: "name",
    scope: "organization",
    except: ["destroyed", "failed"],
    source:
      "The cluster's name, at most 255 characters, unique among your organization's clusters that aren't destroyed or failed.",
  },
  {
    api: "cloud",
    resource: "kafka_topic",
    field: "name",
    scope: "parent",
    source:
      "The topic's name, unique in the cluster, 1–249 letters, digits, dots, hyphens and underscores.",
  },
  {
    api: "cloud",
    resource: "kafka_user",
    field: "username",
    scope: "parent",
    source:
      "The name clients sign in with, unique in the cluster, up to 64 lowercase letters, digits, hyphens and underscores.",
  },
  {
    api: "cloud",
    resource: "kubernetes_cluster",
    field: "name",
    scope: "organization",
    except: ["failed", "destroyed"],
    source:
      "The cluster's name, up to 255 characters. Must be unique among the organization's clusters that aren't `failed` or `destroyed`.",
  },
  {
    api: "cloud",
    resource: "kubernetes_node_pool",
    field: "name",
    scope: "parent",
    except: ["destroyed"],
    source: "The node pool's name, unique among the cluster's node pools.",
  },
  {
    api: "cloud",
    resource: "mysql",
    field: "name",
    scope: "organization",
    except: ["destroyed", "failed"],
    source:
      "The instance's name, at most 255 characters. Must be unique among your organization's MySQL instances that aren't destroyed or failed.",
  },
  {
    api: "cloud",
    resource: "object_cache_bucket",
    field: "name",
    scope: "parent",
    source:
      "The bucket name clients use with the object cache … Must be unique in the object cache.",
  },
  {
    api: "cloud",
    resource: "otlp",
    field: "name",
    scope: "organization",
    source: "The export's name, up to 255 characters. Must be unique in the organization.",
  },
  {
    api: "cloud",
    resource: "postgres",
    field: "name",
    scope: "organization",
    except: ["destroyed", "failed"],
    source:
      "The instance's name, at most 255 characters. Must be unique among the organization's PostgreSQL instances that aren't destroyed or failed.",
  },
  {
    api: "cloud",
    resource: "reserved_ip",
    field: "name",
    scope: "organization",
    source: "The reserved IP's name, unique in the organization.",
  },
  {
    api: "cloud",
    resource: "server",
    field: "name",
    scope: "organization",
    except: ["destroyed", "terminated"],
    source:
      "The server's name, unique among the organization's servers that aren't destroyed or terminated.",
  },
  {
    api: "cloud",
    resource: "server_pool",
    field: "name",
    scope: "team",
    source: "The pool's name, unique in the team.",
  },
  {
    api: "cloud",
    resource: "valkey",
    field: "name",
    scope: "organization",
    except: ["destroyed", "failed"],
    source:
      "The instance's name, up to 255 characters. Must be unique among the organization's live Valkey instances.",
  },
  {
    api: "cloud",
    resource: "volume",
    field: "name",
    scope: "organization",
    // Observed live 2026-12-01: a volume whose create `failed` (and whose delete answers
    // `volume_destroyed`) doesn't hold its name; a new volume was created with it.
    except: ["destroyed", "failed"],
    source:
      "The volume's name. Must be unique among the organization's volumes. A deleted volume's name can be used again.",
  },
  {
    api: "account",
    resource: "team",
    field: "name",
    scope: "organization",
    ignoreCase: true,
    source: "The team's name. Must be unique in the organization, ignoring letter case.",
  },
  {
    api: "incidents",
    resource: "severity",
    field: "name",
    scope: "team",
    ignoreCase: true,
    source: "The severity's name, unique within the team, ignoring case.",
  },
  {
    api: "incidents",
    resource: "status_page",
    field: "subdomain",
    scope: "global",
    source: "Subdomain of the page's default address. Must be unique across Better Stack.",
  },
];
