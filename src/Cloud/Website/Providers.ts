/**
 * What `Cloud.Website.*` needs registered in `BetterStack.providers()`, as
 * `@alchemy.run/hetzner`'s `providers()` registers it: Alchemy's framework
 * build resource (`Website.Server`, from `alchemy/Website/Server`) and the
 * `Command.Build` / `Command.Dev` resources `StaticSite` declares. Neither is
 * registered by Alchemy itself. Not exported from the package: `src/Cloud/index.ts`
 * merges these into the Cloud namespace's `resources` / `providers()`.
 */
import * as Command from "alchemy/Command";
import {
  Server as WebsiteServer,
  ServerProvider as WebsiteServerProvider,
} from "alchemy/Website/Server";
import * as Layer from "effect/Layer";

/** The resource classes the website composites declare besides `Cloud.*` ones. */
export const websiteResources = [WebsiteServer, Command.Build, Command.Dev] as const;

/** Their providers. */
export const websiteProviders = () => Layer.mergeAll(WebsiteServerProvider(), Command.providers());
