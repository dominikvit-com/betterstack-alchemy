import { Resource } from "alchemy/Resource";
import { stringifyApplicationIds } from "../internal/applicationIds.ts";
import { crud } from "../internal/crud.ts";
import { mapItems, mapOutput } from "../internal/ops.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Errors from "../sdk/services/errors.ts";

/** Props of {@link SlackIntegration}: the integration to take over, and the settings to apply. */
export interface SlackIntegrationProps
  extends Omit<Errors.UpdateErrorsSlackIntegrationRequest, "id" | "teamId">, TeamProp {
  /**
   * The id of the Slack integration to take over: one connected in the Better
   * Stack web app (Errors → Integrations → Slack), from
   * [List Slack integrations](https://betterstack.com/docs/errors/api/integrations/slack/list/).
   * Changing it takes over that integration instead; the previous one keeps
   * its settings.
   */
  integrationId: string;
}

/** Attributes of {@link SlackIntegration}: the integration as the API returns it. */
export interface SlackIntegrationAttributes extends Omit<
  Errors.ErrorsSlackIntegration,
  "applications"
> {
  /** Applications whose errors this integration posts, each with its environments (ids as strings). */
  applications?: Errors.UpdateErrorsSlackIntegrationRequestApplicationsList | undefined;
}

/** Props for {@link SlackIntegration.lookup}. */
export interface SlackIntegrationLookup {
  /** The integration's id. */
  id: string;
  /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type SlackIntegration = Resource<
  "BetterStack.Errors.SlackIntegration",
  SlackIntegrationProps,
  SlackIntegrationAttributes,
  never,
  Providers,
  SlackIntegrationLookup
>;

/**
 * An Error tracking Slack integration: the Slack channel that gets error
 * notifications, which errors reach it and how updates are posted.
 *
 * The API cannot create or delete one: connect Slack in the Better Stack web
 * app first (it needs Slack's OAuth consent), then this resource **takes
 * over** the integration named by `integrationId` and applies the settings
 * you declare. Destroying the resource only forgets it; the integration and
 * its settings stay in Better Stack. A missing `integrationId` fails the
 * deploy.
 *
 * `applications` and `tagFilter` are replaced as a whole on update;
 * `notifications` changes only the toggles sent, and only the toggles you
 * declare are compared with what the API answers.
 *
 * @see https://betterstack.com/docs/errors/api/integrations/slack/update/
 *
 * ### Configuring a connected Slack integration
 * **Example:** Post new errors of one application to the channel, in threads
 * ```typescript
 * const errors = yield* BetterStack.Errors.Application("api-errors", {
 *   platform: "bun_errors",
 * });
 * yield* BetterStack.Errors.SlackIntegration("slack", {
 *   integrationId: "12345",
 *   applications: [{ applicationId: errors.id, environments: ["production"] }],
 *   postUpdates: "thread_based",
 *   occurrenceThresholdCount: 50,
 *   occurrenceThresholdInterval: "hour",
 * });
 * ```
 *
 * @resource
 * @product Errors
 */
export const SlackIntegration = Resource<SlackIntegration>("BetterStack.Errors.SlackIntegration");

const normalize = ({ applications, ...integration }: Errors.ErrorsSlackIntegration) => ({
  ...integration,
  applications: stringifyApplicationIds(applications),
});

export const SlackIntegrationProvider = () =>
  crud(SlackIntegration, {
    ops: {
      read: mapOutput(Errors.getErrorsSlackIntegration, normalize),
      update: Errors.updateErrorsSlackIntegration,
      list: mapItems(Errors.listErrorsSlackIntegration, normalize),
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
