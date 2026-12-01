/**
 * The site's brand mark as the social cards draw it. This is the ONE place the
 * cards get the mark from: to swap the logo, replace the SVG below (any
 * viewBox, any colours; keep it square or adjust `size` usage in card.ts).
 *
 * It is the "seal" (a ring, a down-pointing triangle and three rising
 * strokes, one colour): own artwork, not Better Stack's or Alchemy's logo.
 * The cards show it small in the header row, so this is the small cut, the
 * same paths as `public/favicon.svg` and `components/starlight/SiteTitle.astro`.
 * Satori draws it as an image from a data URI, so the SVG is rendered exactly
 * as written.
 */
import { h, type Node } from "./node.ts";

const svg = (color: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" fill="none" stroke="${color}" stroke-linecap="round" stroke-linejoin="round"><circle cx="48" cy="48" r="41" stroke-width="6"/><path d="M18.12 30.75H77.88L48 82.5Z" stroke-width="5.5"/><path d="M39.4 53.5L38.03 49.74M48 53.5L44.58 44.1M56.6 53.5L51.13 38.46" stroke-width="5.5"/></svg>`;

/** The mark at `size` px square, in white like the site header. */
export const BrandMark = ({ size }: { size: number }): Node =>
  h("img", {
    src: `data:image/svg+xml;base64,${Buffer.from(svg("#FFFFFF")).toString("base64")}`,
    width: size,
    height: size,
    style: { width: size, height: size, flexShrink: 0 },
  });
