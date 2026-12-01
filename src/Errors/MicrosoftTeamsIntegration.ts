import { Resource } from "alchemy/Resource";
import { stringifyApplicationIds } from "../internal/applicationIds.ts";
import { crud } from "../internal/crud.ts";
import { mapItems, mapOutput } from "../internal/ops.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Errors from "../sdk/services/errors.ts";

/** Props of {@link MicrosoftTeamsIntegration}: the integration to take over, and the settings to apply. */
export interface MicrosoftTeamsIntegrationProps
  extends Omit<Errors.UpdateErrorsMicrosoftTeamsIntegrationRequest, "id" | "teamId">, TeamProp {
  /**
   * The id of the Microsoft Teams integration to take over: one connected in the Better
   * Stack web app (Errors → Integrations → Microsoft Teams), from
   * [List Microsoft Teams integrations](https://betterstack.com/docs/errors/api/integrations/microsoft-teams/list/).
   * Changing it takes over that integration instead; the previous one keeps
   * its settings.
   */
  integrationId: string;
}

/** Attributes of {@link MicrosoftTeamsIntegration}: the integration as the API returns it. */
export interface MicrosoftTeamsIntegrationAttributes extends Omit<
  Errors.ErrorsMicrosoftTeamsIntegration,
  "routes"
> {
  /**
   * Which applications' errors go to which channels, in the request's shape:
   * application ids as strings, channels by id.
   */
  routes?: Errors.UpdateErrorsMicrosoftTeamsIntegrationRequestRoutesList | undefined;
}

/** Props for {@link MicrosoftTeamsIntegration.lookup}. */
export interface MicrosoftTeamsIntegrationLookup {
  /** The integration's id. */
  id: string;
  /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type MicrosoftTeamsIntegration = Resource<
  "BetterStack.Errors.MicrosoftTeamsIntegration",
  MicrosoftTeamsIntegrationProps,
  MicrosoftTeamsIntegrationAttributes,
  never,
  Providers,
  MicrosoftTeamsIntegrationLookup
>;

/**
 * An Error tracking Microsoft Teams integration: which errors reach which
 * channels of the team the Better Stack app was added to.
 *
 * The API cannot create or delete one: add the Better Stack app to a Microsoft
 * Teams team from the Better Stack web app first, then this resource **takes
 * over** the integration named by `integrationId` and applies the settings
 * you declare. Destroying the resource only forgets it; the integration and
 * its settings stay in Better Stack. A missing `integrationId` fails the
 * deploy.
 *
 * `routes` and `tagFilter` are replaced as a whole on update;
 * `notifications` changes only the toggles sent, and only the toggles you
 * declare are compared with what the API answers. A route's channels are
 * named by id only: the channel names Teams shows are not kept in the
 * attributes.
 *
 * @see https://betterstack.com/docs/errors/api/integrations/microsoft-teams/update/
 *
 * ### Configuring a connected Microsoft Teams integration
 * **Example:** Route one application's production errors to a channel
 * ```typescript
 * const errors = yield* BetterStack.Errors.Application("api-errors", {
 *   platform: "bun_errors",
 * });
 * yield* BetterStack.Errors.MicrosoftTeamsIntegration("teams", {
 *   integrationId: "12345",
 *   routes: [
 *     {
 *       applications: [{ applicationId: errors.id, environments: ["production"] }],
 *       channels: [{ id: "19:a1b2c3d4e5f6@thread.tacv2" }],
 *     },
 *   ],
 *   occurrenceThresholdCount: 10,
 *   occurrenceThresholdInterval: "hour",
 * });
 * ```
 *
 * @resource
 * @product Errors
 */
export const MicrosoftTeamsIntegration = Resource<MicrosoftTeamsIntegration>(
  "BetterStack.Errors.MicrosoftTeamsIntegration",
);

const normalize = ({ routes, ...integration }: Errors.ErrorsMicrosoftTeamsIntegration) => ({
  ...integration,
  // The request names a channel by id only; the response adds its name.
  routes: routes?.map(({ applications, channels, ...route }) => ({
    ...route,
    ...(applications === undefined ? {} : { applications: stringifyApplicationIds(applications) }),
    ...(channels === undefined ? {} : { channels: channels.map(({ id }) => ({ id })) }),
  })),
});

export const MicrosoftTeamsIntegrationProvider = () =>
  crud(MicrosoftTeamsIntegration, {
    ops: {
      read: mapOutput(Errors.getErrorsMicrosoftTeamsIntegration, normalize),
      update: Errors.updateErrorsMicrosoftTeamsIntegration,
      list: mapItems(Errors.listErrorsMicrosoftTeamsIntegration, normalize),
    },
    key: (integration) => ({ id: integration.id }),
    takeOver: (props) => ({ id: props.integrationId }),
    // The API merges `notifications`: only the declared toggles are compared.
    compare: { notifications: "subset" },
    replaceOn: ["integrationId"],
    stables: ["id", "teamId"],
    // Never deleted, so nothing to nuke.
    nuke: { skip: true },
  });
