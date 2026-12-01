import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { crud } from "../internal/crud.ts";
import { listWithParent, withParent } from "../internal/ops.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Telemetry from "../sdk/services/telemetry.ts";

/** Props of {@link AwsLogGroupSubscription}. */
export interface AwsLogGroupSubscriptionProps
  extends Omit<Telemetry.CreateAwsLogGroupSubscriptionRequest, "teamId">, TeamProp {}

/** Attributes of {@link AwsLogGroupSubscription}: the override as the API returns it, with its source. */
export interface AwsLogGroupSubscriptionAttributes extends Telemetry.AwsLogGroupSubscription {
  /** The `aws` source the override belongs to. */
  sourceId: string;
}

/** Props for {@link AwsLogGroupSubscription.lookup}: find an override this stack doesn't manage. */
export interface AwsLogGroupSubscriptionLookup {
  /** The `aws` source it belongs to. */
  sourceId: string;
  /** The override's id. */
  id: string;
  /** Team that owns the source, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type AwsLogGroupSubscription = Resource<
  "BetterStack.Telemetry.AwsLogGroupSubscription",
  AwsLogGroupSubscriptionProps,
  AwsLogGroupSubscriptionAttributes,
  never,
  Providers,
  AwsLogGroupSubscriptionLookup
>;

/**
 * An override that subscribes a CloudWatch log group to an `aws`
 * {@link Source}, or keeps it unsubscribed (`subscribed: false`) even when the
 * source subscribes new log groups automatically, before the source has
 * found the group.
 *
 * `sourceId`, `region` and `name` identify the log group: changing one
 * replaces the override. `subscribed` changes in place.
 *
 * @see https://betterstack.com/docs/logs/api/aws-log-group-subscriptions/
 *
 * ### Subscribing a log group
 * **Example:** Subscribe one log group, keep another out
 * ```typescript
 * const aws = yield* BetterStack.Telemetry.Source("aws", { platform: "aws" });
 * yield* BetterStack.Telemetry.AwsLogGroupSubscription("api-logs", {
 *   sourceId: aws.id,
 *   region: "us-east-1",
 *   name: "/aws/lambda/api",
 *   subscribed: true,
 * });
 * yield* BetterStack.Telemetry.AwsLogGroupSubscription("noisy-logs", {
 *   sourceId: aws.id,
 *   region: "us-east-1",
 *   name: "/aws/lambda/noisy",
 *   subscribed: false,
 * });
 * ```
 *
 * @resource
 * @product Telemetry
 */
export const AwsLogGroupSubscription = Resource<AwsLogGroupSubscription>(
  "BetterStack.Telemetry.AwsLogGroupSubscription",
);

const parent = ["sourceId"] as const;

export const AwsLogGroupSubscriptionProvider = () =>
  crud(AwsLogGroupSubscription, {
    ops: {
      create: withParent(Telemetry.createAwsLogGroupSubscription, parent),
      read: withParent(Telemetry.getAwsLogGroupSubscription, parent),
      update: Telemetry.updateAwsLogGroupSubscription,
      delete: Telemetry.deleteAwsLogGroupSubscription,
      list: listWithParent(Telemetry.listAwsLogGroupSubscription, parent),
    },
    key: (override) => ({ sourceId: override.sourceId, id: override.id }),
    lookup: { key: ({ sourceId, id }) => ({ sourceId, id }) },
    list: {
      // Every `aws` source's overrides.
      parents: Telemetry.listSource.items({}).pipe(
        Stream.filter((source) => source.platform === "aws"),
        Stream.runCollect,
        Effect.map((sources) => Array.from(sources, (source) => ({ sourceId: source.id }))),
      ),
    },
    stables: ["id", "sourceId", "teamId", "createdAt"],
  });
