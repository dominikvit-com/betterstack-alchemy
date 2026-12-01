/**
 * Per-section sidebars. Starlight builds one sidebar from `sidebar.ts`
 * (three groups: Guides, API reference, Compatibility); this middleware
 * keeps only the current section's group and lifts its children to the top
 * level, so the other sections' links are not in the page at all (not
 * hidden with CSS). Its top-level groups are open by default; deeper groups
 * stay collapsed unless they hold the current page (Starlight's rule).
 * Prev/next are recomputed inside the section, honouring `prev: false` /
 * `next: false` in frontmatter.
 *
 * It also adds each page's social card (`/og/<slug>.png`, drawn by
 * `pages/og/[...slug].png.ts`) to the head: `og:image` with its size, type
 * and alt, and `twitter:image`. Those need an absolute URL, so they are only
 * emitted when `site` is set (SITE_URL, or VERCEL_PROJECT_PRODUCTION_URL on
 * Vercel); a local build without it writes the images but no image tags,
 * as Starlight writes no canonical or `og:url` then. A page whose frontmatter
 * `head` sets its own `og:image` keeps it.
 */
import { defineRouteMiddleware, type StarlightRouteData } from "@astrojs/starlight/route-data";
import { cardAlt, cardTitle, OG_HEIGHT, OG_WIDTH, ogImagePath } from "./og/paths.ts";
import { sectionOf } from "./sections.ts";

type Entry = StarlightRouteData["sidebar"][number];
type Link = Extract<Entry, { type: "link" }>;

const links = (entries: Entry[]): Link[] =>
  entries.flatMap((e) => (e.type === "link" ? [e] : links(e.entries)));

export const onRequest = defineRouteMiddleware((context) => {
  const route = context.locals.starlightRoute;
  const section = sectionOf(context.url.pathname);

  const hasImage = route.head.some((t) => t.attrs?.property === "og:image");
  if (context.site && !hasImage) {
    const image = new URL(ogImagePath(route.entry.id), context.site).href;
    const alt = cardAlt(section.label, cardTitle(route.entry.id, route.entry.data.title));
    const meta = (key: "property" | "name", name: string, content: string) => ({
      tag: "meta" as const,
      attrs: { [key]: name, content },
    });
    route.head.push(
      meta("property", "og:image", image),
      meta("property", "og:image:width", String(OG_WIDTH)),
      meta("property", "og:image:height", String(OG_HEIGHT)),
      meta("property", "og:image:type", "image/png"),
      meta("property", "og:image:alt", alt),
      meta("name", "twitter:image", image),
      meta("name", "twitter:image:alt", alt),
    );
  }

  const group = route.sidebar.find((e) => e.type === "group" && e.label === section.label);
  if (!group || group.type !== "group") return;
  route.sidebar = group.entries.map((e) => (e.type === "group" ? { ...e, collapsed: false } : e));

  const flat = links(route.sidebar).filter((l) => !l.href.includes("#"));
  const i = flat.findIndex((l) => l.isCurrent);
  const data = route.entry.data as { prev?: unknown; next?: unknown };
  route.pagination = {
    prev: data.prev === false || i <= 0 ? undefined : flat[i - 1],
    next: data.next === false || i === -1 ? undefined : flat[i + 1],
  };
});
