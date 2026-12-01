/**
 * The social card (Open Graph / X image) of a docs page: a 1200×630 PNG drawn
 * at build time with satori (layout → SVG) and sharp (SVG → PNG).
 *
 * Design: the site's dark theme (theme.css): page #0B0C14, primary text
 * white, body #C9D3EE, secondary #939DB8, brand #7C87F7 / brand text #98A4F7.
 * Header row = the site's own mark + "betterstack-alchemy" + "Unofficial"
 * tag, as in the navbar; below, the section (Guides / API reference /
 * Compatibility), the page title in Geist (the site's heading face) and the
 * description in Inter. Contrast on #0B0C14: white 19.6:1, #C9D3EE 13.0:1,
 * #98A4F7 8.0:1, #939DB8 7.2:1 — cards are mostly seen as thumbnails.
 *
 * Text is wrapped here, not by satori: every word is measured with the real
 * font (opentype.js), the title takes the largest size at which it fits in
 * two (else three) lines and is balanced like the site's `text-wrap:
 * balance` h1, and the description is clamped with an ellipsis to the lines
 * left. Identifiers (`Cloud.KubernetesScheduledSnapshot`) may break after a
 * dot. Each line is then laid out as its own row, so nothing clips.
 *
 * Fonts are static-weight WOFF files from @fontsource (OFL; satori cannot
 * read WOFF2 or variable fonts), read from node_modules: no network.
 */
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import opentype from "opentype.js";
import satori from "satori";
import sharp from "sharp";
import { BrandMark } from "./mark.ts";
import { h } from "./node.ts";
import { OG_HEIGHT, OG_WIDTH } from "./paths.ts";

export type Card = {
  /** The section the page belongs to (`sections.ts`). */
  section: string;
  /** The big line. */
  title: string;
  /** The page description, if it has one. */
  description?: string | undefined;
};

const C = {
  page: "#0B0C14",
  primary: "#FFFFFF",
  body: "#C9D3EE",
  secondary: "#939DB8",
  brandText: "#98A4F7",
  line: "rgba(147, 157, 184, 0.28)",
};

// Geometry (px). Content column = card minus the side padding.
const PAD_X = 72;
const PAD_TOP = 60;
const PAD_BOTTOM = 64;
const COLUMN = OG_WIDTH - 2 * PAD_X;
const HEADER_H = 48;
const HEADER_GAP = 40; // minimum space between header and text block
const EYEBROW = { size: 26, lineHeight: 32, gap: 20 };
const TITLE = {
  sizes: [96, 88, 84, 80, 76, 72, 68, 64, 60, 56, 52, 48],
  lineHeight: 1.08,
  tracking: -0.02,
};
const DESC = { size: 30, lineHeight: 42, gap: 26, width: 1000, maxLines: 3 };

const require = createRequire(import.meta.url);
const fontFile = (pkg: string, file: string) => readFile(require.resolve(`${pkg}/files/${file}`));

interface Fonts {
  satori: { name: string; data: Buffer; weight: 400 | 500 | 600; style: "normal" }[];
  title: opentype.Font;
  body: opentype.Font;
}

let fonts: Promise<Fonts> | undefined;
const loadFonts = () =>
  (fonts ??= (async () => {
    const [inter400, inter500, inter600, geist500] = await Promise.all([
      fontFile("@fontsource/inter", "inter-latin-400-normal.woff"),
      fontFile("@fontsource/inter", "inter-latin-500-normal.woff"),
      fontFile("@fontsource/inter", "inter-latin-600-normal.woff"),
      fontFile("@fontsource/geist", "geist-latin-500-normal.woff"),
    ]);
    const parse = (b: Buffer) =>
      opentype.parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    return {
      satori: [
        { name: "Inter", data: inter400, weight: 400, style: "normal" },
        { name: "Inter", data: inter500, weight: 500, style: "normal" },
        { name: "Inter", data: inter600, weight: 600, style: "normal" },
        { name: "Geist", data: geist500, weight: 500, style: "normal" },
      ],
      title: parse(geist500),
      body: parse(inter400),
    };
  })());

// ------------------------------------------------------------------ wrapping

type Measure = (text: string) => number;

const measurer =
  (font: opentype.Font, size: number, tracking = 0): Measure =>
  (text) =>
    font.getAdvanceWidth(text, size, { kerning: true }) + tracking * size * [...text].length;

/**
 * Break opportunities: after spaces, and after a dot inside an identifier
 * (`Cloud.` / `KubernetesScheduledSnapshot`). Each token keeps its trailing
 * space so lines join back exactly.
 */
const tokens = (text: string): string[] => text.match(/[^\s.]+\.(?=\S)|\S+\s*|\s+/g) ?? [];

/** Greedy wrap; returns undefined when a single token is wider than `width`. */
const wrap = (text: string, width: number, measure: Measure): string[] | undefined => {
  const lines: string[] = [];
  let line = "";
  for (const token of tokens(text)) {
    const next = line + token;
    if (measure(next.trimEnd()) <= width) {
      line = next;
      continue;
    }
    if (measure(token.trimEnd()) > width) return undefined;
    lines.push(line.trimEnd());
    line = token;
  }
  if (line.trim()) lines.push(line.trimEnd());
  return lines;
};

/** The narrowest width that still wraps into the same number of lines (`text-wrap: balance`). */
const balance = (text: string, width: number, measure: Measure): string[] => {
  const target = wrap(text, width, measure)!;
  if (target.length < 2) return target;
  let lo = width / target.length;
  let hi = width;
  while (hi - lo > 1) {
    const mid = (lo + hi) / 2;
    const lines = wrap(text, mid, measure);
    if (lines && lines.length <= target.length) hi = mid;
    else lo = mid;
  }
  return wrap(text, hi, measure)!;
};

const fitTitle = (title: string, font: opentype.Font) => {
  for (const maxLines of [2, 3]) {
    for (const size of TITLE.sizes) {
      const measure = measurer(font, size, TITLE.tracking);
      const lines = wrap(title, COLUMN, measure);
      if (lines && lines.length <= maxLines)
        return { size, lines: balance(title, COLUMN, measure) };
    }
  }
  // Pathological: smallest size, hard-clamped to three lines.
  const size = TITLE.sizes.at(-1)!;
  const measure = measurer(font, size, TITLE.tracking);
  return { size, lines: clamp(title, COLUMN, 3, measure) };
};

/** Greedy wrap into at most `max` lines, ending the last with "…" when text is cut. */
const clamp = (text: string, width: number, max: number, measure: Measure): string[] => {
  if (max <= 0) return [];
  const all = wrap(text, width, measure) ?? [text];
  if (all.length <= max) return all;
  const lines = all.slice(0, max);
  let last = `${lines[max - 1]} ${all[max]}`;
  while (last && measure(`${last}…`) > width) last = last.replace(/\s*\S+\s*$/, "");
  lines[max - 1] = `${last.replace(/[\s,;:.—-]+$/, "")}…`;
  return lines;
};

// -------------------------------------------------------------------- layout

const layout = (card: Card, f: Fonts) => {
  const title = fitTitle(card.title, f.title);
  const titleLineH = Math.round(title.size * TITLE.lineHeight);
  const textArea = OG_HEIGHT - PAD_TOP - PAD_BOTTOM - HEADER_H - HEADER_GAP;
  // The section line, unless the page is the section's own index ("API reference").
  const eyebrow = card.section.toLowerCase() !== card.title.toLowerCase();
  const used = (eyebrow ? EYEBROW.lineHeight + EYEBROW.gap : 0) + title.lines.length * titleLineH;
  const descLines = Math.min(
    DESC.maxLines,
    Math.floor((textArea - used - DESC.gap) / DESC.lineHeight),
  );
  const description = card.description
    ? clamp(card.description, DESC.width, descLines, measurer(f.body, DESC.size))
    : [];

  const lines = (texts: string[], style: Record<string, unknown>) =>
    texts.map((t) => h("div", { style: { display: "flex", whiteSpace: "pre", ...style } }, t));

  return h(
    "div",
    {
      style: {
        width: OG_WIDTH,
        height: OG_HEIGHT,
        boxSizing: "border-box",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        paddingTop: PAD_TOP,
        paddingRight: PAD_X,
        paddingBottom: PAD_BOTTOM,
        paddingLeft: PAD_X,
        backgroundColor: C.page,
        backgroundImage:
          "radial-gradient(circle at 100% 0%, rgba(124, 135, 247, 0.26) 0%, rgba(124, 135, 247, 0.08) 32%, rgba(124, 135, 247, 0) 60%)",
        fontFamily: "Inter",
        color: C.body,
      },
    },
    // Header: mark, name, "Unofficial" (as the navbar shows it).
    h(
      "div",
      { style: { display: "flex", alignItems: "center", height: HEADER_H, gap: 16 } },
      BrandMark({ size: 44 }),
      h(
        "div",
        {
          style: {
            display: "flex",
            fontSize: 32,
            fontWeight: 600,
            letterSpacing: "-0.01em",
            color: C.primary,
          },
        },
        "betterstack-alchemy",
      ),
      h(
        "div",
        {
          style: {
            display: "flex",
            marginLeft: 4,
            paddingTop: 3,
            paddingRight: 14,
            paddingBottom: 5,
            paddingLeft: 14,
            border: `1.5px solid ${C.line}`,
            borderRadius: 9999,
            fontSize: 20,
            fontWeight: 500,
            color: C.secondary,
          },
        },
        "Unofficial",
      ),
    ),
    // Text block, anchored to the bottom.
    h(
      "div",
      { style: { display: "flex", flexDirection: "column" } },
      eyebrow &&
        h(
          "div",
          {
            style: {
              display: "flex",
              alignItems: "center",
              gap: 12,
              height: EYEBROW.lineHeight,
              marginBottom: EYEBROW.gap,
              fontSize: EYEBROW.size,
              fontWeight: 500,
              color: C.brandText,
            },
          },
          h("div", {
            style: { width: 10, height: 10, borderRadius: 9999, backgroundColor: C.brandText },
          }),
          card.section,
        ),
      ...lines(title.lines, {
        fontFamily: "Geist",
        fontWeight: 500,
        fontSize: title.size,
        lineHeight: `${titleLineH}px`,
        height: titleLineH,
        letterSpacing: `${TITLE.tracking}em`,
        color: C.primary,
      }),
      description.length > 0 &&
        h(
          "div",
          { style: { display: "flex", flexDirection: "column", marginTop: DESC.gap } },
          ...lines(description, {
            fontSize: DESC.size,
            lineHeight: `${DESC.lineHeight}px`,
            height: DESC.lineHeight,
            color: C.body,
          }),
        ),
    ),
  );
};

/** Lay a card out as SVG (text as paths). */
export const renderSvg = async (card: Card): Promise<string> => {
  const f = await loadFonts();
  return satori(layout(card, f), {
    width: OG_WIDTH,
    height: OG_HEIGHT,
    fonts: f.satori,
    // OG_DEBUG=1 draws every layout box: handy when changing the card.
    debug: process.env.OG_DEBUG === "1",
  });
};

/** Render a card to PNG bytes. */
export const renderCard = async (card: Card): Promise<Uint8Array<ArrayBuffer>> => {
  const svg = await renderSvg(card);
  // Truecolor keeps the glow smooth. zlib level 6: ~30 ms and ~110 KB a card;
  // level 9 saves ~10% for twice the time, palette quantizing ~100 ms more.
  const png = await sharp(Buffer.from(svg)).png({ compressionLevel: 6 }).toBuffer();
  return new Uint8Array(png);
};
