import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Telemetry from "../sdk/services/telemetry.ts";

/** Props of {@link SourceAwsAccount}. */
export interface SourceAwsAccountProps
  extends
    Pick<
      Telemetry.UpdateSourceRequest,
      "awsAccountId" | "awsRoleArn" | "awsExternalId" | "awsAutoSubLogGroups"
    >,
    TeamProp {
  /** The `aws` source to connect the account to. Changing it manages another source. */
  sourceId: string;
}

/** Attributes of {@link SourceAwsAccount}: the connection as the source reports it. */
export interface SourceAwsAccountAttributes {
  /** The `aws` source the account is connected to. */
  sourceId: string;
  /** Team that owns the source, such as `t123`. */
  teamId?: string | undefined;
  /** The source's platform (`aws`). */
  platform?: string | undefined;
  /** Whether new CloudWatch log groups are subscribed automatically when they're discovered. */
  awsAutoSubLogGroups?: boolean | undefined;
  /** Better Stack's id of the connected AWS account, when the props named one. Never returned by the API. */
  awsAccountId?: string | undefined;
}

/**
 * Props for {@link SourceAwsAccount.lookup}: the AWS account connection of a source this stack
 * doesn't manage, found by the source's id. The lookup reads the source as
 * it is; check `platform` (`aws`) when the id could name another kind of source.
 */
export interface SourceAwsAccountLookup {
  /** The `aws` source's id. */
  sourceId: string;
  /** Team that owns the source, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type SourceAwsAccount = Resource<
  "BetterStack.Telemetry.SourceAwsAccount",
  SourceAwsAccountProps,
  SourceAwsAccountAttributes,
  never,
  Providers,
  SourceAwsAccountLookup
>;

/**
 * The AWS account connected to an `aws` {@link Source}, through the IAM role
 * from Better Stack's CloudFormation stack (`awsRoleArn` + `awsExternalId`),
 * or by reusing an account another `aws` source connected (`awsAccountId`,
 * Better Stack's own id, not the 12-digit AWS one). Exactly one of
 * `awsRoleArn` and `awsAccountId`; `awsRoleArn` goes with `awsExternalId`.
 *
 * There is no create or delete: the resource takes over the source named by
 * `sourceId` and applies these settings to it. Destroying it only forgets
 * it; nothing changes in Better Stack. The role ARN, external id and account
 * id are never returned, so changes are detected against the previous
 * deploy's props, never against the live source.
 *
 * @see https://betterstack.com/docs/logs/aws/
 *
 * ### Connecting an AWS account
 * **Example:** The role from Better Stack's CloudFormation stack
 * ```typescript
 * const aws = yield* BetterStack.Telemetry.Source("aws", { platform: "aws" });
 * yield* BetterStack.Telemetry.SourceAwsAccount("aws-account", {
 *   sourceId: aws.id,
 *   awsRoleArn: Redacted.make("arn:aws:iam::123456789012:role/better-stack"),
 *   awsExternalId: Redacted.make("external-id-from-the-stack"),
 *   awsAutoSubLogGroups: true,
 * });
 * ```
 *
 * ### Looking up an existing connection
 * **Example:** Read the AWS account connection of a source by its id
 * ```typescript
 * const existing = BetterStack.Telemetry.SourceAwsAccount.lookup({ sourceId: "123456" });
 * ```
 *
 * @resource
 * @product Telemetry
 */
export const SourceAwsAccount = Resource<SourceAwsAccount>(
  "BetterStack.Telemetry.SourceAwsAccount",
);

export const SourceAwsAccountProvider = () =>
  crud(SourceAwsAccount, {
    ops: { read: Telemetry.getSource, update: Telemetry.updateSource },
    key: (account) => ({ id: account.sourceId }),
    takeOver: (props) => ({ sourceId: props.sourceId }),
    toAttributes: (source) => ({
      sourceId: source.id,
      teamId: source.teamId,
      platform: source.platform,
      awsAutoSubLogGroups: source.awsAutoSubLogGroups,
    }),
    echo: ["awsAccountId"],
    replaceOn: ["sourceId"],
    list: false,
    lookup: { key: ({ sourceId }) => ({ sourceId }) },
    stables: ["sourceId", "teamId"],
  });
