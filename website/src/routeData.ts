/**
 * Per-section sidebars. Starlight builds one sidebar from `sidebar.ts`
 * (three groups: Guides, API reference, Compatibility); this middleware
 * keeps only the current section's group and lifts its children to the top
 * level, so the other sections' links are not in the page at all (not
 * hidden with CSS). Its top-level groups are open by default; deeper groups
 * stay collapsed unless they hold the current page (Starlight's rule).
 * Prev/next are recomputed inside the section, honouring `prev: false` /
 * `next: false` in frontmatter.
 */
import { defineRouteMiddleware, type StarlightRouteData } from "@astrojs/starlight/route-data";
import { sectionOf } from "./sections.ts";

type Entry = StarlightRouteData["sidebar"][number];
type Link = Extract<Entry, { type: "link" }>;

const links = (entries: Entry[]): Link[] =>
  entries.flatMap((e) => (e.type === "link" ? [e] : links(e.entries)));

export const onRequest = defineRouteMiddleware((context) => {
  const route = context.locals.starlightRoute;
  const section = sectionOf(context.url.pathname);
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
