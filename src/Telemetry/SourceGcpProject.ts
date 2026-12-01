import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Telemetry from "../sdk/services/telemetry.ts";

/** Props of {@link SourceGcpProject}. */
export interface SourceGcpProjectProps
  extends
    Pick<
      Telemetry.UpdateSourceRequest,
      "gcpAccountId" | "gcpProjectId" | "gcpProjectNumber" | "gcpLogFilter"
    >,
    TeamProp {
  /** The `gcp` source to connect the project to. Changing it manages another source. */
  sourceId: string;
}

/** Attributes of {@link SourceGcpProject}: the connection as the source reports it. */
export interface SourceGcpProjectAttributes {
  /** The `gcp` source the project is connected to. */
  sourceId: string;
  /** Team that owns the source, such as `t123`. */
  teamId?: string | undefined;
  /** The source's platform (`gcp`). */
  platform?: string | undefined;
  /** The Google Cloud Logging query that selects which logs the source receives, `null` for every log. */
  gcpLogFilter?: string | null | undefined;
  /** The connected project's id, as the props named it. Never returned by the API. */
  gcpProjectId?: string | undefined;
  /** Better Stack's id of the reused project connection, when the props named one. Never returned by the API. */
  gcpAccountId?: string | undefined;
}

/**
 * Props for {@link SourceGcpProject.lookup}: the GCP project connection of a source this stack
 * doesn't manage, found by the source's id. The lookup reads the source as
 * it is; check `platform` (`gcp`) when the id could name another kind of source.
 */
export interface SourceGcpProjectLookup {
  /** The `gcp` source's id. */
  sourceId: string;
  /** Team that owns the source, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type SourceGcpProject = Resource<
  "BetterStack.Telemetry.SourceGcpProject",
  SourceGcpProjectProps,
  SourceGcpProjectAttributes,
  never,
  Providers,
  SourceGcpProjectLookup
>;

/**
 * The GCP project connected to a `gcp` {@link Source}, through Workload
 * Identity Federation from the Better Stack GCP module (`gcpProjectId` +
 * `gcpProjectNumber`), or by reusing a project another `gcp` source
 * connected (`gcpAccountId`, Better Stack's own id). Exactly one of
 * `gcpProjectId` and `gcpAccountId`; `gcpProjectId` goes with
 * `gcpProjectNumber`.
 *
 * There is no create or delete: the resource takes over the source named by
 * `sourceId` and applies these settings to it. Destroying it only forgets
 * it; nothing changes in Better Stack. The project id, number and account id
 * are never returned, so changes are detected against the previous deploy's
 * props.
 *
 * `gcpLogFilter` must be set in a later request than the one that connects
 * the project, so it is sent by its own update after the connection. Send
 * `null` to forward every log again (removing it from the config leaves the
 * filter as it is).
 *
 * @see https://betterstack.com/docs/logs/google-cloud/
 *
 * ### Connecting a GCP project
 * **Example:** A project with a log filter
 * ```typescript
 * const gcp = yield* BetterStack.Telemetry.Source("gcp", { platform: "gcp" });
 * yield* BetterStack.Telemetry.SourceGcpProject("gcp-project", {
 *   sourceId: gcp.id,
 *   gcpProjectId: "my-project",
 *   gcpProjectNumber: "123456789012",
 *   gcpLogFilter: 'severity >= "WARNING"',
 * });
 * ```
 *
 * ### Looking up an existing connection
 * **Example:** Read the GCP project connection of a source by its id
 * ```typescript
 * const existing = BetterStack.Telemetry.SourceGcpProject.lookup({ sourceId: "123456" });
 * ```
 *
 * @resource
 * @product Telemetry
 */
export const SourceGcpProject = Resource<SourceGcpProject>(
  "BetterStack.Telemetry.SourceGcpProject",
);

export const SourceGcpProjectProvider = () =>
  crud(SourceGcpProject, {
    ops: { read: Telemetry.getSource, update: Telemetry.updateSource },
    key: (project) => ({ id: project.sourceId }),
    takeOver: (props) => ({ sourceId: props.sourceId }),
    toAttributes: (source) => ({
      sourceId: source.id,
      teamId: source.teamId,
      platform: source.platform,
      gcpLogFilter: source.gcpLogFilter,
    }),
    echo: ["gcpProjectId", "gcpAccountId"],
    replaceOn: ["sourceId"],
    inPlace: {
      // Its own request, after the one that connects the project.
      gcpLogFilter: {
        set: (project, gcpLogFilter) =>
          Telemetry.updateSource({ id: project.sourceId, teamId: project.teamId, gcpLogFilter }),
      },
    },
    list: false,
    lookup: { key: ({ sourceId }) => ({ sourceId }) },
    stables: ["sourceId", "teamId"],
  });
