/**
 * One social card per docs page, prerendered to `dist/og/<slug>.png` (the
 * home page's is `/og/index.png`). The head tags pointing at them are added
 * in `routeData.ts`; the card itself is drawn by `src/og/card.ts`.
 */
import { availableParallelism } from "node:os";
import type { APIRoute, GetStaticPaths } from "astro";
import { getCollection } from "astro:content";
import { type Card, renderCard } from "../../og/card.ts";
import { cardTitle, ogSlug, pagePath } from "../../og/paths.ts";
import { sectionOf } from "../../sections.ts";

const cards = async (): Promise<{ slug: string; card: Card }[]> =>
  (await getCollection("docs")).map((entry) => ({
    slug: ogSlug(entry.id),
    card: {
      section: sectionOf(pagePath(entry.id)).label,
      title: cardTitle(entry.id, entry.data.title),
      description: entry.data.description,
    },
  }));

export const getStaticPaths = (async () =>
  (await cards()).map(({ slug, card }) => ({
    params: { slug },
    props: card,
  }))) satisfies GetStaticPaths;

/**
 * Astro prerenders endpoints one at a time, but most of a card's time is the
 * PNG encode, which sharp runs off the main thread. So a production build
 * starts every card on the first request, a few in flight at once, and each
 * request then takes its own (measured: ~13 s one at a time, 3–6 s like
 * this, for 194 cards). `astro dev` renders only the card asked for.
 */
let batch: Promise<Map<string, Promise<Uint8Array<ArrayBuffer>>>> | undefined;
const renderAll = async () => {
  const all = await cards();
  const out = new Map(
    all.map(({ slug }) => [slug, Promise.withResolvers<Uint8Array<ArrayBuffer>>()]),
  );
  let next = 0;
  const worker = async () => {
    while (next < all.length) {
      const { slug, card } = all[next++]!;
      const job = out.get(slug)!;
      await renderCard(card).then(job.resolve, job.reject);
    }
  };
  for (let i = 0; i < Math.max(2, availableParallelism()); i++) void worker();
  // A failure surfaces in that card's own request, not as an unhandled rejection.
  for (const job of out.values()) job.promise.catch(() => {});
  return new Map([...out].map(([slug, job]) => [slug, job.promise]));
};

export const GET: APIRoute<Card, { slug: string }> = async ({ params, props }) => {
  let png: Promise<Uint8Array<ArrayBuffer>> | undefined;
  if (import.meta.env.PROD) png = (await (batch ??= renderAll())).get(params.slug);
  return new Response(await (png ?? renderCard(props)), {
    headers: { "Content-Type": "image/png" },
  });
};
