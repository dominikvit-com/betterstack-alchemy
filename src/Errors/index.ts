/**
 * Better Stack Errors resources — the Errors API, `errors.betterstack.com`: applications, application groups, releases, integrations.
 *
 * Adding a resource `src/Errors/<Resource>.ts` takes three insertions here:
 * `export * from "./<Resource>.ts";`, its resource class in {@link resources},
 * and its `<Resource>Provider()` layer in {@link providers}.
 */
import * as Layer from "effect/Layer";
import { Application, ApplicationProvider } from "./Application.ts";
import { ApplicationGroup, ApplicationGroupProvider } from "./ApplicationGroup.ts";
import { JiraIntegration, JiraIntegrationProvider } from "./JiraIntegration.ts";
import { LinearIntegration, LinearIntegrationProvider } from "./LinearIntegration.ts";
import {
  MicrosoftTeamsIntegration,
  MicrosoftTeamsIntegrationProvider,
} from "./MicrosoftTeamsIntegration.ts";
import { Release, ReleaseProvider } from "./Release.ts";
import { SlackIntegration, SlackIntegrationProvider } from "./SlackIntegration.ts";

export * from "./Application.ts";
export * from "./ApplicationGroup.ts";
export * from "./Dsn.ts";
export * from "./JiraIntegration.ts";
export * from "./LinearIntegration.ts";
export * from "./MicrosoftTeamsIntegration.ts";
export * from "./Reference.ts";
export * from "./RegisterRelease.ts";
export * from "./RegisterReleaseHttp.ts";
export * from "./Release.ts";
export * from "./SlackIntegration.ts";

/**
 * The Errors resource classes, registered in the BetterStack provider
 * collection by `providers()` in `src/Providers.ts`.
 */
export const resources = [
  Application,
  ApplicationGroup,
  JiraIntegration,
  LinearIntegration,
  MicrosoftTeamsIntegration,
  Release,
  SlackIntegration,
] as const;

/**
 * The Errors resource provider layers, merged into the package-wide
 * `BetterStack.providers()`. Not a complete provider layer on its own: the
 * SDK credentials, HTTP client and retry policy come from `providers()`.
 */
export const providers = () =>
  Layer.mergeAll(
    ApplicationProvider(),
    ApplicationGroupProvider(),
    JiraIntegrationProvider(),
    LinearIntegrationProvider(),
    MicrosoftTeamsIntegrationProvider(),
    ReleaseProvider(),
    SlackIntegrationProvider(),
  );
