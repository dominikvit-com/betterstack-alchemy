// file: src/ping-service.ts
import * as BetterStack from "betterstack-alchemy";
import { Box } from "./server.ts";

export const Ping = BetterStack.Cloud.Service("Ping", {
  server: Box,
  main: new URL("./ping.ts", import.meta.url).href,
  port: 3001,
  env: { GREETING: "pong" },
});

export type PingEnv = BetterStack.Cloud.InferEnv<typeof Ping>;
