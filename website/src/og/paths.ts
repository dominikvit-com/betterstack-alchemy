/**
 * Where a docs page's social card lives and what it says. Shared by the image
 * endpoint (`pages/og/[...slug].png.ts`) and the head tags (`routeData.ts`),
 * kept free of the renderer so pages don't import satori.
 */

/** Card size: the 1.91:1 large-image size Open Graph, X, LinkedIn and Slack expect. */
export const OG_WIDTH = 1200;
export const OG_HEIGHT = 630;

/** The `[...slug]` param of the card for a docs entry id (`index` for the home page). */
export const ogSlug = (entryId: string): string => entryId.replace(/(^|\/)index$/, "") || "index";

/** Site-relative path of the card for a docs entry id: `/og/<slug>.png`. */
export const ogImagePath = (entryId: string): string => `/og/${ogSlug(entryId)}.png`;

/** The page's pathname for a docs entry id, as Starlight routes it. */
export const pagePath = (entryId: string): string => {
  const slug = entryId.replace(/(^|\/)index$/, "");
  return slug ? `/${slug}/` : "/";
};

/**
 * The big line on a card: the page title, except where the title repeats the
 * site name that the card's header already shows (the home page).
 */
export const cardTitle = (entryId: string, title: string): string =>
  ogSlug(entryId) === "index" ? "Alchemy provider for Better Stack" : title;

/** Alt text for a card: what the image shows. */
export const cardAlt = (section: string, title: string): string =>
  `betterstack-alchemy, unofficial docs · ${section}: ${title}`;
