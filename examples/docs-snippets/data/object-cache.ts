// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const accessKeyId = yield* Config.Redacted("AWS_ACCESS_KEY_ID");
    const secretAccessKey = yield* Config.Redacted("AWS_SECRET_ACCESS_KEY");
    // #region cache
    const cache = yield* BetterStack.Cloud.ObjectCache("assets", {
      type: "OP100",
      buckets: [
        {
          originEndpoint: "https://s3.us-west-2.amazonaws.com",
          originBucket: "my-assets",
          originRegion: "us-west-2",
          originAccessKeyId: accessKeyId,
          originSecretAccessKey: secretAccessKey,
        },
      ],
      cacheTtlSeconds: 3600,
      publicAccess: true,
    });
    // #endregion cache

    // #region bucket
    yield* BetterStack.Cloud.ObjectCacheBucket("media", {
      objectProxyId: cache.id,
      originEndpoint: "https://s3.us-west-2.amazonaws.com",
      originBucket: "my-media",
      originRegion: "us-west-2",
      originAccessKeyId: accessKeyId,
      originSecretAccessKey: secretAccessKey,
    });
    // #endregion bucket

    // #region private
    const network = yield* BetterStack.Cloud.Network("private", {
      ipPrefix: "10.0.0.0",
      ipPrefixLength: 24,
    });
    yield* BetterStack.Cloud.ObjectCache("internal", {
      type: "OP100",
      buckets: [
        {
          originEndpoint: "https://s3.us-west-2.amazonaws.com",
          originBucket: "my-assets",
          originAccessKeyId: accessKeyId,
          originSecretAccessKey: secretAccessKey,
        },
      ],
      networkIds: [network.id],
      publicAccess: false,
    });
    // #endregion private

    return { endpoints: cache.endpoints };
  }),
);
