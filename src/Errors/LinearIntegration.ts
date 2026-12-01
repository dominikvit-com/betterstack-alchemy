import { Resource } from "alchemy/Resource";
import { stringifyApplicationIds } from "../internal/applicationIds.ts";
import { crud } from "../internal/crud.ts";
import { mapItems, mapOutput } from "../internal/ops.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Errors from "../sdk/services/errors.ts";

/** Props of {@link LinearIntegration}: the integration to take over, and the settings to apply. */
export interface LinearIntegrationProps
  extends Omit<Errors.UpdateErrorsLinearIntegrationRequest, "id" | "teamId">, TeamProp {
  /**
   * The id of the Linear integration to take over: one connected in the Better
   * Stack web app (Errors → Integrations → Linear), from
   * [List Linear integrations](https://betterstack.com/docs/errors/api/integrations/linear/list/).
   * Changing it takes over that integration instead; the previous one keeps
   * its settings.
   */
  integrationId: string;
}

/** Attributes of {@link LinearIntegration}: the integration as the API returns it. */
export interface LinearIntegrationAttributes extends Omit<
  Errors.ErrorsLinearIntegration,
  "applications"
> {
  /** Applications whose errors this integration posts, each with its environments (ids as strings). */
  applications?: Errors.UpdateErrorsLinearIntegrationRequestApplicationsList | undefined;
}

/** Props for {@link LinearIntegration.lookup}. */
export interface LinearIntegrationLookup {
  /** The integration's id. */
  id: string;
  /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type LinearIntegration = Resource<
  "BetterStack.Errors.LinearIntegration",
  LinearIntegrationProps,
  LinearIntegrationAttributes,
  never,
  Providers,
  LinearIntegrationLookup
>;

/**
 * An Error tracking Linear integration: which errors are filed as Linear
 * issues, with which issue properties, and how errors and issues are kept in
 * sync.
 *
 * The API cannot create or delete one: connect Linear in the Better Stack web
 * app first (it needs Linear's OAuth consent), then this resource **takes
 * over** the integration named by `integrationId` and applies the settings
 * you declare. Destroying the resource only forgets it; the integration and
 * its settings stay in Better Stack. A missing `integrationId` fails the
 * deploy.
 *
 * `applications`, `tagFilter` and `linearLabelIds` are replaced as a whole on
 * update; `notifications` changes only the toggles sent, and only the toggles
 * you declare are compared with what the API answers. Changing
 * `linearTeamId` clears the status, project and label ids unless they are
 * declared too. The Linear ids are easiest to pick once on the
 * integration's **Configure** page and read back with `lookup`.
 *
 * @see https://betterstack.com/docs/errors/api/integrations/linear/update/
 *
 * ### Configuring a connected Linear integration
 * **Example:** File errors as Linear issues that resolve with the error
 * ```typescript
 * const errors = yield* BetterStack.Errors.Application("api-errors", {
 *   platform: "bun_errors",
 * });
 * yield* BetterStack.Errors.LinearIntegration("linear", {
 *   integrationId: "12345",
 *   applications: [{ applicationId: errors.id, environments: ["production"] }],
 *   linearTeamId: "9cfb482a-81e3-4154-b5b9-2c805e70a02d",
 *   autoResolve: true,
 *   autoReopen: true,
 *   syncComments: true,
 * });
 * ```
 *
 * @resource
 * @product Errors
 */
export const LinearIntegration = Resource<LinearIntegration>(
  "BetterStack.Errors.LinearIntegration",
);

const normalize = ({ applications, ...integration }: Errors.ErrorsLinearIntegration) => ({
  ...integration,
  applications: stringifyApplicationIds(applications),
});

export const LinearIntegrationProvider = () =>
  crud(LinearIntegration, {
    ops: {
      read: mapOutput(Errors.getErrorsLinearIntegration, normalize),
      update: Errors.updateErrorsLinearIntegration,
      list: mapItems(Errors.listErrorsLinearIntegration, normalize),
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
