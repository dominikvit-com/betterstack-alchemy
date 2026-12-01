/**
 * The server and volume the Service fixtures run on. Module-scope
 * declarations, as a user writes them (`examples/cloud-service`).
 */
import * as BetterStack from "../../../../src/index.ts";

export const API_PORT = 3000;
export const ASYNC_PORT = 3001;

/** The box every fixture Service deploys onto. */
export const Box = BetterStack.Cloud.Server("Box", {
  serverType: "AM1",
  image: "ubuntu-26-04",
  ...(process.env.BETTERSTACK_TEST_MODE === "live" ? {} : { teamId: "t1" }),
});
