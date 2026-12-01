// file: src/server.ts
import * as BetterStack from "betterstack-alchemy";

export const Box = BetterStack.Cloud.Server("Box", {
  serverType: "AM1",
  image: "ubuntu-26-04",
});
