/**
 * The site's three sections: the header's primary links, and the one place
 * that maps a route to its section. Each section has its own sidebar: the
 * group with the same label in `sidebar.ts`, which `routeData.ts` puts in
 * place of the full tree for every page of that section.
 */
export interface Section {
  /** Header link text and the label of its group in `sidebar.ts`. */
  label: string;
  /** Where the header link goes: the section's first page. */
  href: string;
}

export const sections = [
  { label: "Guides", href: "/" },
  { label: "API reference", href: "/reference/" },
  { label: "Compatibility", href: "/compatibility/" },
] as const satisfies readonly Section[];

/** The section a pathname belongs to; everything that is not reference or compatibility is a guide. */
export const sectionOf = (pathname: string): (typeof sections)[number] => {
  const path = pathname.endsWith("/") ? pathname : `${pathname}/`;
  if (path.startsWith("/reference/")) return sections[1];
  if (path.startsWith("/compatibility/")) return sections[2];
  return sections[0];
};
