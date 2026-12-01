/**
 * An async Service: no Effect, a plain `fetch(request, env)` handler
 * (`./ping.ts`), typed by `InferEnv`.
 */
import * as BetterStack from "../../../src/index.ts";
import { Box, PING_PORT } from "./shared.ts";

export const Ping = BetterStack.Cloud.Service("Ping", {
  server: Box,
  main: new URL("./ping.ts", import.meta.url).href,
  port: PING_PORT,
  env: { GREETING: "pong" },
});

export type PingEnv = BetterStack.Cloud.InferEnv<typeof Ping>;
