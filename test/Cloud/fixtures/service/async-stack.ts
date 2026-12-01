/**
 * The async (no-Effect) Service fixture's declaration: `main` is a plain
 * `fetch(request, env)` handler, `InferEnv` types its `env`.
 */
import * as BetterStack from "../../../../src/index.ts";
import { ASYNC_PORT, Box } from "./shared.ts";

export const Ping = BetterStack.Cloud.Service("Ping", {
  server: Box,
  main: new URL("./async-handler.ts", import.meta.url).href,
  port: ASYNC_PORT,
  env: { GREETING: "pong", COUNT: 3 },
});

export type PingEnv = BetterStack.Cloud.InferEnv<typeof Ping>;
