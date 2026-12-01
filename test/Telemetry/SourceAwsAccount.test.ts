import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { mock, mode, name, providers, sdk } from "../support/index.ts";

/**
 * Offline only: connecting an AWS account makes Better Stack assume the IAM
 * role in a real AWS account. The `aws` source is seeded in the mock, as one
 * connected through the web app would be.
 */
const { test } = Test.make({ providers: providers() });
const offline = test.provider.skipIf(mode !== "offline");
const options = { tags: ["provider:betterstack:telemetry", "unit"], timeout: 60_000 };

const seedAwsSource = (suffix: string) =>
  mock.seed("telemetry", "source", {
    name: name(suffix),
    platform: "aws",
    aws_auto_sub_log_groups: true,
  }).id;

/** Requests that reached the seeded source since `mark`. */
const requestsTo = (id: string, mark: number) =>
  mock.requests({ since: mark }).filter((r) => r.path.endsWith(`/sources/${id}`));

const role = (arn: string) => ({
  awsRoleArn: Redacted.make(arn),
  awsExternalId: Redacted.make("external-id-from-the-stack"),
});

offline(
  "takes over the source: connect, no-op, update, move, and forget on destroy",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const sourceId = seedAwsSource("source-aws-account");

      // Take over: the role is sent with the auto-subscribe setting
      let mark = mock.mark();
      const connected = yield* stack.deploy(
        BetterStack.Telemetry.SourceAwsAccount("Account", {
          sourceId,
          ...role("arn:aws:iam::123456789012:role/better-stack"),
          awsAutoSubLogGroups: false,
        }),
      );
      expect(connected.sourceId).toEqual(sourceId);
      expect(connected.platform).toEqual("aws");
      expect(connected.awsAutoSubLogGroups).toEqual(false);
      const patches = requestsTo(sourceId, mark).filter((r) => r.method === "PATCH");
      expect(patches.map((r) => r.body)).toEqual([
        {
          aws_role_arn: "arn:aws:iam::123456789012:role/better-stack",
          aws_external_id: "external-id-from-the-stack",
          aws_auto_sub_log_groups: false,
        },
      ]);
      expect(requestsTo(sourceId, mark).some((r) => r.method === "POST")).toEqual(false);

      // No-op: the role is never returned, so it compares against the previous deploy
      mark = mock.mark();
      yield* stack.deploy(
        BetterStack.Telemetry.SourceAwsAccount("Account", {
          sourceId,
          ...role("arn:aws:iam::123456789012:role/better-stack"),
          awsAutoSubLogGroups: false,
        }),
      );
      expect(requestsTo(sourceId, mark).filter((r) => r.method !== "GET")).toEqual([]);

      // Update: only what changed
      mark = mock.mark();
      yield* stack.deploy(
        BetterStack.Telemetry.SourceAwsAccount("Account", {
          sourceId,
          ...role("arn:aws:iam::123456789012:role/better-stack-2"),
          awsAutoSubLogGroups: false,
        }),
      );
      expect(
        requestsTo(sourceId, mark)
          .filter((r) => r.method === "PATCH")
          .map((r) => r.body),
      ).toEqual([{ aws_role_arn: "arn:aws:iam::123456789012:role/better-stack-2" }]);
      const live = yield* sdk(Telemetry.getSource({ id: sourceId }));
      expect(live.awsAutoSubLogGroups).toEqual(false);

      // Another source: manages that one instead; the first is left as it is
      const otherId = seedAwsSource("source-aws-account-other");
      const moved = yield* stack.deploy(
        BetterStack.Telemetry.SourceAwsAccount("Account", {
          sourceId: otherId,
          awsAccountId: "4242",
        }),
      );
      expect(moved.sourceId).toEqual(otherId);
      expect(moved.awsAccountId).toEqual("4242");
      expect((yield* sdk(Telemetry.getSource({ id: sourceId }))).id).toEqual(sourceId);

      // Destroy only forgets: the sources still exist, nothing was deleted
      mark = mock.mark();
      yield* stack.destroy();
      expect(mock.requests({ since: mark }).filter((r) => r.method === "DELETE")).toEqual([]);
      expect((yield* sdk(Telemetry.getSource({ id: otherId }))).platform).toEqual("aws");
    }),
  options,
);

offline(
  "a role the API refuses fails with a typed 422; a missing source fails the deploy",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const sourceId = seedAwsSource("source-aws-account-bad");
      mock.failNext({ operationId: "update_source" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Telemetry.SourceAwsAccount("Account", {
            sourceId,
            ...role("arn:aws:iam::123456789012:role/not-assumable"),
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();

      // Nothing to take over: the deploy fails after only reading it.
      const mark = mock.mark();
      const exit = yield* Effect.exit(
        stack.deploy(
          BetterStack.Telemetry.SourceAwsAccount("Missing", {
            sourceId: "999999",
            ...role("arn:aws:iam::123456789012:role/better-stack"),
          }),
        ),
      );
      expect(Exit.isFailure(exit)).toEqual(true);
      const toMissing = requestsTo("999999", mark);
      expect(toMissing.length).toBeGreaterThan(0);
      expect(toMissing.every((r) => r.method === "GET")).toEqual(true);
      yield* stack.destroy();
    }),
  options,
);

offline(
  "the JSDoc example: an aws source connected through the stack's role",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const account = yield* stack.deploy(
        Effect.gen(function* () {
          const aws = yield* BetterStack.Telemetry.Source("aws", { platform: "aws" });
          return yield* BetterStack.Telemetry.SourceAwsAccount("aws-account", {
            sourceId: aws.id,
            awsRoleArn: Redacted.make("arn:aws:iam::123456789012:role/better-stack"),
            awsExternalId: Redacted.make("external-id-from-the-stack"),
            awsAutoSubLogGroups: true,
          });
        }),
      );
      expect(account.awsAutoSubLogGroups).toEqual(true);
      yield* stack.destroy();
    }),
  options,
);
