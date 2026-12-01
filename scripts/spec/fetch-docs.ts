#!/usr/bin/env bun
/**
 * fetch-docs -- mirror Better Stack's human API reference for the APIs that have no OpenAPI
 * document (Cloud, and team management), the way distilled mirrors docs-only APIs
 * (`../refs/distilled/stacks/distilled-submodules/spec-repos/cloudflare`).
 *
 * - Enumerate every reference page from the server-rendered docs sidebar:
 *   Cloud: https://betterstack.com/docs/cloud/api/ lists every `/docs/cloud/api/<group>/<page>/`.
 *   Account: the sidebar of https://betterstack.com/docs/uptime/api/teams/list/ lists the
 *   `teams/`, `team-members/` and `roles/` pages.
 * - Download each page's Markdown twin (`<page>.md`). A twin that is missing, not a reference page,
 *   or cut off (an opened `[endpoint]`/`[responses]`/`[params]` block never closed) is fetched as
 *   HTML instead and saved as `<page>.html` for inspection; the generator reads only `.md`.
 * - Save under `spec/manual/source/docs/{cloud,account}/<group>/<page>.md`, plus
 *   `spec/manual/source/docs/manifest.json` (URL, fetched-at, sha256, how it was obtained).
 *   Pages the sidebar no longer lists are kept (a page leaving the docs is not evidence the API is
 *   gone) and reported.
 *
 *   bun scripts/spec/fetch-docs.ts [--concurrency 4]
 *
 * Plain fetch, small concurrency, one retry with backoff. Network only here: generate.ts reads the
 * saved files, so generation stays deterministic and offline.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { root } from "./lib.ts";

const BASE = "https://betterstack.com";
const OUT = path.join(root, "spec/manual/source/docs");
const flagIndex = process.argv.indexOf("--concurrency");
const CONCURRENCY = flagIndex > 0 ? Number(process.argv[flagIndex + 1]) : 4;
const UA =
  "betterstack-alchemy spec mirror (+https://github.com/dominikvit-com/betterstack-alchemy)";

interface Source {
  api: "cloud" | "account";
  index: string;
  /** Matches `/docs/.../<group>/<page>/` hrefs that belong to this API; group 1 = group, 2 = page. */
  pattern: RegExp;
}

const SOURCES: Source[] = [
  {
    api: "cloud",
    index: `${BASE}/docs/cloud/api/`,
    pattern: /\/docs\/cloud\/api\/([a-z0-9-]+)\/([a-z0-9-]+)\//,
  },
  {
    api: "account",
    index: `${BASE}/docs/uptime/api/teams/list/`,
    pattern: /\/docs\/uptime\/api\/(teams|team-members|roles)\/([a-z0-9-]+)\//,
  },
];

/**
 * Reference sections of the APIs that DO have an OpenAPI document. Their pages are not mirrored --
 * only indexed (URL -> method, host, path) into `official-index.json`, so the catalog can link each
 * resource to its docs page, verified by a 200 and the page's own [endpoint] block.
 */
const OFFICIAL_INDEXES: { api: string; index: string; prefix: string }[] = [
  { api: "incidents", index: `${BASE}/docs/uptime/api/`, prefix: "/docs/uptime/api/" },
  { api: "telemetry", index: `${BASE}/docs/logs/api/`, prefix: "/docs/logs/api/" },
  { api: "errors", index: `${BASE}/docs/errors/api/`, prefix: "/docs/errors/api/" },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const get = async (url: string): Promise<{ status: number; text: string }> => {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA }, redirect: "follow" });
      const text = await res.text();
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      return { status: res.status, text };
    } catch (e) {
      if (attempt >= 2) throw e;
      await sleep(2000 * (attempt + 1));
    }
  }
};

/** Why a Markdown twin is not a usable reference page, or null when it is. */
const twinProblem = (md: string): string | null => {
  if (!md.startsWith("# ")) return "does not start with a title (not a Markdown reference page)";
  if (/<html|<!doctype/i.test(md.slice(0, 500))) return "is HTML";
  if (!md.includes("[endpoint]")) return "has no [endpoint] block";
  for (const block of ["endpoint", "responses", "params"]) {
    const opens = md.split(`[${block}]`).length - 1;
    const closes = md.split(`[/${block}]`).length - 1;
    if (opens !== closes) return `is truncated ([${block}] opened ${opens}, closed ${closes})`;
  }
  if (!/^path = "/m.test(md) || !/^method = "/m.test(md)) return "has no method/path";
  return null;
};

const uniq = (xs: string[]) => [...new Set(xs)].sort();
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

interface Entry {
  api: string;
  group: string;
  page: string;
  url: string;
  markdownUrl: string;
  file: string;
  obtained: "markdown" | "no-reference" | "html" | "failed" | "kept";
  sha256: string | null;
  fetchedAt: string;
  problem?: string;
}

const run = async () => {
  const fetchedAt = new Date().toISOString().slice(0, 10);
  const entries: Entry[] = [];
  for (const src of SOURCES) {
    const idx = await get(src.index);
    if (idx.status !== 200) throw new Error(`${src.index}: HTTP ${idx.status}`);
    const pages = new Map<string, [string, string]>();
    for (const m of idx.text.matchAll(new RegExp(src.pattern.source, "g")))
      pages.set(`${m[1]}/${m[2]}`, [m[1]!, m[2]!]);
    if (pages.size === 0)
      throw new Error(`${src.index} listed no pages -- the sidebar markup changed`);
    console.log(`${src.api}: ${pages.size} pages in the sidebar of ${src.index}`);
    const prefix = src.pattern.source.startsWith("\\/docs\\/cloud")
      ? "/docs/cloud/api"
      : "/docs/uptime/api";
    for (const [, [group, page]] of [...pages].sort(([a], [b]) => a.localeCompare(b))) {
      const url = `${BASE}${prefix}/${group}/${page}/`;
      entries.push({
        api: src.api,
        group,
        page,
        url,
        markdownUrl: `${BASE}${prefix}/${group}/${page}.md`,
        file: path.join(src.api, group, `${page}.md`),
        obtained: "failed",
        sha256: null,
        fetchedAt,
      });
    }
  }

  let next = 0;
  const worker = async () => {
    while (next < entries.length) {
      const e = entries[next++]!;
      const target = path.join(OUT, e.file);
      const md = await get(e.markdownUrl);
      // The docs publish some sidebar entries without a reference ("There's no API reference for
      // `x`."): kept as served, so the gap is visible, and skipped by the generator.
      const noReference =
        md.status === 200 &&
        md.text.startsWith("# ") &&
        md.text.includes("There's no API reference");
      const problem = md.status === 200 ? twinProblem(md.text) : `HTTP ${md.status}`;
      if (!problem || noReference) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const tmp = `${target}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, md.text);
        fs.renameSync(tmp, target);
        e.obtained = noReference ? "no-reference" : "markdown";
        e.sha256 = sha256(md.text);
        if (noReference) console.warn(`! ${e.url}: the docs have no API reference for this page`);
        continue;
      }
      e.problem = `markdown twin ${problem}`;
      const html = await get(e.url);
      if (
        html.status === 200 &&
        /\[endpoint\]|<h1/i.test(html.text) &&
        !/Page not found/i.test(html.text)
      ) {
        const htmlFile = target.replace(/\.md$/, ".html");
        fs.mkdirSync(path.dirname(htmlFile), { recursive: true });
        fs.writeFileSync(htmlFile, html.text);
        e.obtained = "html";
        e.file = e.file.replace(/\.md$/, ".html");
        e.sha256 = sha256(html.text);
      } else if (fs.existsSync(target)) {
        e.obtained = "kept";
        e.sha256 = sha256(fs.readFileSync(target, "utf8"));
        e.problem += `; page HTTP ${html.status}; previous copy kept`;
      } else {
        e.problem += `; page HTTP ${html.status}`;
      }
      console.warn(`! ${e.url}: ${e.problem}`);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  // Pages present locally but no longer in the sidebar: kept, reported.
  const listed = new Set(entries.map((e) => e.file.replace(/\.html$/, ".md")));
  const orphans: string[] = [];
  for (const api of ["cloud", "account"]) {
    const dir = path.join(OUT, api);
    if (!fs.existsSync(dir)) continue;
    for (const group of fs.readdirSync(dir).sort())
      for (const f of fs.readdirSync(path.join(dir, group)).sort())
        if (f.endsWith(".md") && !listed.has(path.join(api, group, f)))
          orphans.push(path.join(api, group, f));
  }

  const manifest = {
    $comment:
      "Written by scripts/spec/fetch-docs.ts. One entry per reference page in the docs sidebar.",
    sources: SOURCES.map((s) => s.index),
    counts: {
      pages: entries.length,
      markdown: entries.filter((e) => e.obtained === "markdown").length,
      noReference: entries.filter((e) => e.obtained === "no-reference").length,
      html: entries.filter((e) => e.obtained === "html").length,
      kept: entries.filter((e) => e.obtained === "kept").length,
      failed: entries.filter((e) => e.obtained === "failed").length,
    },
    notInSidebar: orphans,
    pages: entries,
  };
  // Official APIs: index every sidebar page by its [endpoint].
  const indexed: {
    api: string;
    url: string;
    method: string;
    baseUrl: string;
    path: string;
    title: string;
    sha256: string;
  }[] = [];
  const skipped: { url: string; reason: string }[] = [];
  const queue: { api: string; url: string }[] = [];
  for (const src of OFFICIAL_INDEXES) {
    const idx = await get(src.index);
    if (idx.status !== 200) throw new Error(`${src.index}: HTTP ${idx.status}`);
    const re = new RegExp(`${src.prefix.replace(/\//g, "\\/")}[a-z0-9/_-]+\\/`, "g");
    const urls = uniq([...idx.text.matchAll(re)].map((m) => m[0]));
    console.log(`${src.api}: ${urls.length} pages in the sidebar of ${src.index}`);
    for (const u of urls) queue.push({ api: src.api, url: `${BASE}${u}` });
  }
  let qi = 0;
  const indexWorker = async () => {
    while (qi < queue.length) {
      const { api, url } = queue[qi++]!;
      const md = await get(`${url.replace(/\/$/, "")}.md`);
      if (md.status !== 200) {
        skipped.push({ url, reason: `HTTP ${md.status}` });
        continue;
      }
      const method = /^method = "([^"]+)"/m.exec(md.text)?.[1];
      const baseUrl = /^base_url = "([^"]+)"/m.exec(md.text)?.[1];
      const p = /^path = "([^"]+)"/m.exec(md.text)?.[1];
      if (!md.text.startsWith("# ") || !method || !baseUrl || !p) {
        skipped.push({ url, reason: "not a reference page (no [endpoint])" });
        continue;
      }
      indexed.push({
        api,
        url,
        method,
        baseUrl,
        path: p,
        title: md.text.split("\n")[0]!.slice(2).trim(),
        sha256: sha256(md.text),
      });
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, indexWorker));
  indexed.sort((a, b) => a.url.localeCompare(b.url));
  skipped.sort((a, b) => a.url.localeCompare(b.url));
  const oi = path.join(OUT, "official-index.json");
  fs.writeFileSync(
    `${oi}.tmp-${process.pid}`,
    JSON.stringify(
      {
        $comment:
          "Written by scripts/spec/fetch-docs.ts: the reference pages of the APIs with an OpenAPI document, by endpoint.",
        fetchedAt,
        sources: OFFICIAL_INDEXES.map((s) => s.index),
        pages: indexed,
        skipped,
      },
      null,
      2,
    ) + "\n",
  );
  fs.renameSync(`${oi}.tmp-${process.pid}`, oi);
  console.log(`official index: ${indexed.length} reference pages, ${skipped.length} skipped`);

  fs.mkdirSync(OUT, { recursive: true });
  const mf = path.join(OUT, "manifest.json");
  fs.writeFileSync(`${mf}.tmp-${process.pid}`, JSON.stringify(manifest, null, 2) + "\n");
  fs.renameSync(`${mf}.tmp-${process.pid}`, mf);
  console.log(
    JSON.stringify(manifest.counts),
    orphans.length ? `not in sidebar: ${orphans.join(", ")}` : "",
  );
  if (manifest.counts.failed) process.exitCode = 1;
};

await run();
