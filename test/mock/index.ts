/**
 * Offline mock of the Better Stack APIs, driven by the specs. Tests use it
 * through `test/support` (`providers()`, `sdk()`, `mock`); import this
 * module directly only to test the mock itself.
 */
import { MockServer } from "./server.ts";

export {
  DEFAULT_OPTIONS,
  errorBody,
  MockServer,
  Tenant,
  type FailureMatch,
  type InjectedResponse,
  type MockOptions,
  type MockRecord,
  type RecordedRequest,
  type RequestFilter,
  type SeedOptions,
} from "./server.ts";
export type { ApiName } from "./spec.ts";
export type { HeartbeatPing, Ingested } from "./dataplane.ts";

const KEY = Symbol.for("betterstack-alchemy/test/mock/server");

/** The process-wide mock server, started on first use (one per test process). */
export const mockServer = (): MockServer => {
  const holder = globalThis as unknown as Record<symbol, MockServer | undefined>;
  return (holder[KEY] ??= new MockServer());
};
