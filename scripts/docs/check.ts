/**
 * `bun run docs:check` — fails when the docs are stale. Each check names
 * what to do about it.
 *
 *   (a) reference   the committed reference differs from what `docs:gen` writes
 *   (b) symbols     a resource/binding in src/ has no reference page or sidebar
 *                   entry; a hub page is missing from the sidebar; a hub page
 *                   names a symbol (`BetterStack.Cloud.Foo`, `Cloud.Foo`) or a
 *                   /reference/ page that no longer exists
 *   (c) snippets    a hub snippet doesn't type-check against src/ (`tsc -p
 *                   examples/docs-snippets`), a <Snippet> points at a missing file
 *                   or region, or a hub page pastes TypeScript into a fence
 *   (d) links       an internal link or #anchor in the built site is broken
 *                   (runs `astro build` first)
 *   (e) jsdoc       an exported resource/binding lacks a description, an
 *                   `@see` link or an example; a lookup lacks a description
 *   (f) examples    a JSDoc `**Example:**` block of an exported resource/binding
 *                   doesn't type-check against src/. Each block is wrapped in
 *                   the hub snippets' imports and, unless it declares a module
 *                   (`export`/`class`/`import`), in `Effect.gen(function* () {…})`.
 *                   A block that uses a name it doesn't declare (an earlier
 *                   example's `db`, the reader's `Box`, `../alchemy.run.ts`)
 *                   can't be checked alone: it is counted as context-dependent
 *                   and listed with `--verbose`, not failed.
 *
 * Flags: `--only=a,b,…` runs a subset; `--no-build` checks links in the
 * existing website/dist instead of building.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { existingGenerated, generate, REFERENCE_DIR } from "./generate.ts";
import {
  catalogDisagreements,
  collectPages,
  createProgram,
  declaredSymbols,
  exportedNames,
  ROOT,
  WEBSITE,
} from "./model.ts";

const DOCS = path.join(WEBSITE, "src/content/docs");
const SNIPPETS = path.join(ROOT, "examples/docs-snippets");
const DIST = path.join(WEBSITE, "dist");

const args = process.argv.slice(2);
const only = args
  .find((a) => a.startsWith("--only="))
  ?.slice("--only=".length)
  .split(",");
const enabled = (check: string) => !only || only.includes(check);
const build = !args.includes("--no-build");
const verbose = args.includes("--verbose");

const failures = new Map<string, string[]>();
const fail = (check: string, message: string) => {
  failures.set(check, [...(failures.get(check) ?? []), message]);
};
const rel = (file: string) => path.relative(ROOT, file).split(path.sep).join("/");

const walk = (dir: string, pred: (f: string) => boolean): string[] => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .flatMap((entry) => {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) return walk(full, pred);
      return pred(full) ? [full] : [];
    });
};

/** Hand-written hub pages: everything under content/docs except the generated reference. */
const hubPages = walk(DOCS, (f) => /\.mdx?$/.test(f)).filter(
  (f) => !f.startsWith(REFERENCE_DIR + path.sep),
);

const program = createProgram();
const pages = collectPages(program);
const docLinks = new Set(pages.map((p) => `/reference/${p.slug}/`));

// ---------------------------------------------------------------------------
// (a) reference is what generation produces
// ---------------------------------------------------------------------------
if (enabled("a")) {
  const files = generate();
  for (const [file, content] of files) {
    if (!existsSync(file))
      fail("a", `${rel(file)} is missing: run \`bun run docs:gen\` and commit it.`);
    else if (readFileSync(file, "utf8") !== content)
      fail("a", `${rel(file)} is stale: run \`bun run docs:gen\` and commit it.`);
  }
  for (const file of existingGenerated()) {
    if (!files.has(file))
      fail("a", `${rel(file)} is no longer generated: run \`bun run docs:gen\` (it deletes it).`);
  }
}

// ---------------------------------------------------------------------------
// (b) symbols, sidebar, references from the hub
// ---------------------------------------------------------------------------
/**
 * Reviewed disagreements between the site's status and `spec/catalog.json` (`scripts/spec/lib.ts`
 * `deriveStatus` marks a row by ANY gate in its test file and doesn't see the shared server
 * suite). Each is shown on its row of the status table. Remove an entry once the catalog agrees.
 */
const KNOWN_CATALOG_DISAGREEMENTS: Record<string, string> = {};

if (enabled("b")) {
  for (const [symbol, listed] of catalogDisagreements) {
    if (KNOWN_CATALOG_DISAGREEMENTS[symbol] !== listed)
      fail(
        "b",
        `${symbol}: the status table and spec/catalog.json ("${listed}") disagree. Fix scripts/spec/lib.ts deriveStatus or the test's gates, or review it into KNOWN_CATALOG_DISAGREEMENTS.`,
      );
  }
  for (const symbol of Object.keys(KNOWN_CATALOG_DISAGREEMENTS)) {
    if (!catalogDisagreements.has(symbol))
      fail(
        "b",
        `${symbol} no longer disagrees with spec/catalog.json: remove it from KNOWN_CATALOG_DISAGREEMENTS.`,
      );
  }
  const documented = new Set(pages.map((p) => p.symbol));
  for (const decl of declaredSymbols(program)) {
    if (!documented.has(decl.symbol)) {
      fail(
        "b",
        `${decl.symbol} (${decl.kind}, ${decl.source}) has no reference page: tag its JSDoc with @${decl.kind === "binding" ? "binding" : "resource"} and run \`bun run docs:gen\`.`,
      );
    }
  }

  // Navigation (website/src/sidebar.ts + sections.ts): one sidebar group per
  // header section; every reference page in "API reference", every
  // compatibility page in "Compatibility", every other hub page in "Guides";
  // no link twice; each header link lands in its own section.
  type Item = {
    label?: string;
    link?: string;
    items?: Item[];
    autogenerate?: { directory: string };
  };
  const { sidebar } = (await import(path.join(WEBSITE, "src/sidebar.ts"))) as { sidebar: Item[] };
  const { sections } = (await import(path.join(WEBSITE, "src/sections.ts"))) as {
    sections: readonly { label: string; href: string }[];
  };
  const linksOf = (items: Item[]): string[] =>
    items.flatMap((i) => [...(i.link ? [i.link] : []), ...(i.items ? linksOf(i.items) : [])]);
  const autogenerated = (items: Item[]): string[] =>
    items.flatMap((i) => [
      ...(i.autogenerate ? [i.autogenerate.directory] : []),
      ...(i.items ? autogenerated(i.items) : []),
    ]);
  const sectionLinks = new Map<string, Set<string>>();
  for (const section of sections) {
    const group = sidebar.find((i) => i.label === section.label && i.items);
    if (!group) {
      fail(
        "b",
        `website/src/sidebar.ts has no group "${section.label}" for the header section of that name.`,
      );
      continue;
    }
    const links = new Set(linksOf(group.items!));
    sectionLinks.set(section.label, links);
    if (!links.has(section.href))
      fail(
        "b",
        `The header link "${section.label}" (${section.href}) is not in its own sidebar section.`,
      );
  }
  for (const item of sidebar) {
    if (!sections.some((s) => s.label === item.label))
      fail(
        "b",
        `website/src/sidebar.ts: top-level "${item.label ?? item.link}" is not a section of src/sections.ts.`,
      );
  }
  const allLinks = linksOf(sidebar);
  const seen = new Set<string>();
  for (const link of allLinks) {
    if (seen.has(link))
      fail("b", `${link} is in the sidebar (website/src/sidebar.ts) more than once.`);
    seen.add(link);
  }
  const expect = (link: string, label: string, what: string) => {
    if (!seen.has(link))
      fail(
        "b",
        `${what} is not in the sidebar (website/src/sidebar.ts): add { link: "${link}" } under "${label}".`,
      );
    else if (!sectionLinks.get(label)?.has(link))
      fail("b", `${what} (${link}) belongs under "${label}" in website/src/sidebar.ts.`);
  };
  for (const link of docLinks) expect(link, "API reference", `the reference page ${link}`);
  const autoDirs = autogenerated(sidebar);
  for (const page of hubPages) {
    const slug = rel(page)
      .replace(/^website\/src\/content\/docs\//, "")
      .replace(/\.mdx?$/, "")
      .replace(/(^|\/)index$/, "");
    if (slug === "404" || autoDirs.some((d) => slug.startsWith(`${d}/`))) continue; // not-found page; autogenerated groups
    const link = slug === "" ? "/" : `/${slug}/`;
    expect(link, link.startsWith("/compatibility/") ? "Compatibility" : "Guides", rel(page));
  }

  const names = exportedNames(program);
  const NS = "(?:Incidents|Telemetry|Errors|Cloud|Account)";
  const symbolRe = new RegExp(`(?:BetterStack\\.)?\\b(${NS}(?:\\.[A-Z][A-Za-z0-9]*)+)`, "g");
  const sources = [...hubPages, ...walk(SNIPPETS, (f) => /\.tsx?$/.test(f))];
  for (const file of sources) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(symbolRe)) {
      const symbol = m[1]!;
      // `Cloud.Service<Api>` etc.: check the longest dotted prefix that is an export path.
      if (!names.has(symbol)) {
        const parent = symbol.split(".").slice(0, -1).join(".");
        // Allow `Monitor.lookup`-style member access on an existing export.
        if (!(names.has(parent) && /^[a-z]/.test(symbol.split(".").at(-1)!))) {
          fail("b", `${rel(file)} names \`${symbol}\`, which src/ no longer exports.`);
        }
      }
    }
    for (const m of text.matchAll(/\]\((\/reference\/[^)#\s]+)/g)) {
      const link = m[1]!.endsWith("/") ? m[1]! : `${m[1]}/`;
      if (link !== "/reference/" && !docLinks.has(link))
        fail("b", `${rel(file)} links ${m[1]}, which is not a generated reference page.`);
    }
  }
}

// ---------------------------------------------------------------------------
// (c) snippets type-check and are the only TypeScript in the hub
// ---------------------------------------------------------------------------
if (enabled("c")) {
  const tsc = path.join(ROOT, "node_modules/.bin/tsc");
  const result = spawnSync(tsc, ["-p", path.join(SNIPPETS, "tsconfig.json")], {
    cwd: ROOT,
    encoding: "utf8",
  });
  // Only errors in the snippets themselves: errors inside src/ are `bun run typecheck`'s.
  const lines = `${result.stdout}${result.stderr}`
    .split("\n")
    .filter((l) => /error TS/.test(l) && l.startsWith("examples/docs-snippets/"));
  for (const line of lines) fail("c", line.trim());
  const snippetFiles = new Set(
    walk(SNIPPETS, (f) => /\.tsx?$/.test(f)).map((f) =>
      path.relative(SNIPPETS, f).split(path.sep).join("/"),
    ),
  );
  for (const page of hubPages) {
    const text = readFileSync(page, "utf8");
    let inFence = false;
    text.split("\n").forEach((line, i) => {
      const fence = line.match(/^\s*(```+|~~~+)\s*([\w-]*)/);
      if (!fence) return;
      if (!inFence && /^(ts|typescript|tsx|js|javascript|jsx)$/.test(fence[2] ?? "")) {
        fail(
          "c",
          `${rel(page)}:${i + 1} pastes ${fence[2]} into a fence: move it to examples/docs-snippets/ and use <Snippet file="…" />.`,
        );
      }
      if (!inFence && /lang="?(ts|typescript)/.test(line)) {
        fail(
          "c",
          `${rel(page)}:${i + 1} pastes a TypeScript diff: use <Snippet file="…" diffFrom="…" />.`,
        );
      }
      inFence = !inFence;
    });
    for (const m of text.matchAll(/<Snippet\b([^>]*)\/>/g)) {
      const attrs = m[1]!;
      const region = attrs.match(/region="([^"]+)"/)?.[1];
      for (const key of ["file", "diffFrom"]) {
        const target = attrs.match(new RegExp(`${key}="([^"]+)"`))?.[1];
        if (!target) continue;
        if (!snippetFiles.has(target)) {
          fail("c", `${rel(page)} shows examples/docs-snippets/${target}, which does not exist.`);
          continue;
        }
        if (region) {
          const body = readFileSync(path.join(SNIPPETS, target), "utf8");
          if (
            !body.includes(`// #region ${region}\n`) ||
            !body.includes(`// #endregion ${region}`)
          ) {
            fail(
              "c",
              `${rel(page)} shows region "${region}" of examples/docs-snippets/${target}, which has no such region.`,
            );
          }
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// (e) JSDoc has the required parts
// ---------------------------------------------------------------------------
if (enabled("e")) {
  for (const page of pages) {
    const where = `${page.source} ${page.symbol}`;
    if (page.kind === "lookups") {
      for (const fn of page.lookups ?? []) {
        if (!fn.doc.summary) fail("e", `${page.source} ${fn.name}: lookup has no description.`);
      }
      continue;
    }
    if (!page.doc.summary) fail("e", `${where}: no description.`);
    if (page.kind === "layer") continue;
    if (page.doc.see.length === 0) fail("e", `${where}: no @see link to Better Stack's docs.`);
    const examples = page.doc.sections.reduce((n, s) => n + s.examples.length, 0);
    if (examples === 0) fail("e", `${where}: no **Example:** block.`);
  }
}

// ---------------------------------------------------------------------------
// (f) JSDoc examples type-check
// ---------------------------------------------------------------------------
const notes: string[] = [];
if (enabled("f")) {
  // Under node_modules/.cache so nothing lands in the tree; `files` (not
  // `include`, which skips node_modules) and the root package.json's
  // self-reference make `betterstack-alchemy` resolve to src/.
  const dir = path.join(ROOT, "node_modules/.cache/docs-examples");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const HEAD = [
    'import * as Alchemy from "alchemy";',
    'import * as Output from "alchemy/Output";',
    'import * as RemovalPolicy from "alchemy/RemovalPolicy";',
    'import * as BetterStack from "betterstack-alchemy";',
    'import * as Config from "effect/Config";',
    'import * as Effect from "effect/Effect";',
    'import * as Layer from "effect/Layer";',
    'import * as Redacted from "effect/Redacted";',
    'import { HttpServerRequest } from "effect/http/HttpServerRequest";',
    'import * as HttpServerResponse from "effect/http/HttpServerResponse";',
    "void Alchemy, Output, RemovalPolicy, BetterStack, Config, Effect, Layer, Redacted, HttpServerRequest, HttpServerResponse;",
  ].join("\n");
  const origin = new Map<string, string>();
  const files: string[] = [];
  for (const page of pages) {
    if (page.kind !== "resource" && page.kind !== "binding" && page.kind !== "composite") continue;
    for (const section of page.doc.sections) {
      for (const example of section.examples) {
        const code = example.body.match(/```\w*\n([\s\S]*?)\n```/)?.[1];
        if (!code) continue;
        const moduleLevel = /^(export |class |import )/m.test(code);
        const body = moduleLevel
          ? code
          : `export const _example = Effect.gen(function* () {\n${code}\n});`;
        const name = `${files.length}-${page.slug.replace(/\//g, "_")}.ts`;
        writeFileSync(path.join(dir, name), `${HEAD}\n${body}\nexport {};\n`);
        files.push(`./${name}`);
        origin.set(
          name,
          `${page.source} ${page.symbol} — ${section.title}: ${example.title || "example"}`,
        );
      }
    }
  }
  writeFileSync(
    path.join(dir, "tsconfig.json"),
    JSON.stringify({
      extends: path.relative(dir, path.join(ROOT, "tsconfig.check.json")),
      compilerOptions: { noUnusedLocals: false, noUnusedParameters: false },
      files: [...files, path.relative(dir, path.join(ROOT, "src/globals.d.ts"))],
    }),
  );
  const tsc = spawnSync(path.join(ROOT, "node_modules/.bin/tsc"), ["--noEmit", "-p", dir], {
    cwd: ROOT,
    encoding: "utf8",
  });
  const errors = `${tsc.stdout}${tsc.stderr}`
    .split("\n")
    .filter((l) => l.includes("docs-examples/") && / error TS\d+/.test(l));
  const byFile = new Map<string, string[]>();
  for (const line of errors) {
    const file = path.basename(line.split("(")[0]!);
    byFile.set(file, [...(byFile.get(file) ?? []), line.replace(/^.*?docs-examples\//, "")]);
  }
  // Unknown names (TS2304/2552), shorthand without a value (TS18004) and
  // relative imports (TS2307) mean the block needs context it doesn't carry.
  const CONTEXT = /error TS(2304|2552|18004|2307)\b/;
  let contextual = 0;
  for (const [file, lines] of byFile) {
    if (lines.some((l) => CONTEXT.test(l))) {
      contextual++;
      if (verbose) notes.push(`(f) context-dependent, not checked alone: ${origin.get(file)}`);
      continue;
    }
    fail("f", `${origin.get(file)}:\n      ${lines.join("\n      ")}`);
  }
  if (tsc.status !== 0 && errors.length === 0) fail("f", `tsc failed:\n${tsc.stdout}${tsc.stderr}`);
  notes.push(
    `(f) ${files.length} JSDoc examples: ${files.length - contextual} type-checked alone, ${contextual} context-dependent (use names declared elsewhere; --verbose lists them).`,
  );
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// (d) internal links in the built site
// ---------------------------------------------------------------------------
if (enabled("d")) {
  if (build) {
    const result = spawnSync("bun", ["run", "build"], {
      cwd: WEBSITE,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (result.status !== 0) {
      fail(
        "d",
        `astro build failed:\n${`${result.stdout}${result.stderr}`.split("\n").slice(-30).join("\n")}`,
      );
    }
  }
  if (!existsSync(DIST)) fail("d", "website/dist does not exist: build the site first.");
  else {
    const htmlFiles = walk(DIST, (f) => f.endsWith(".html"));
    const ids = new Map<string, Set<string>>();
    const idsOf = (file: string) => {
      let set = ids.get(file);
      if (!set) {
        set = new Set(
          [...readFileSync(file, "utf8").matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!),
        );
        ids.set(file, set);
      }
      return set;
    };
    const resolveTarget = (pathname: string): string | undefined => {
      const clean = decodeURIComponent(pathname).replace(/^\//, "");
      const candidates = [
        path.join(DIST, clean),
        path.join(DIST, clean, "index.html"),
        path.join(DIST, `${clean.replace(/\/$/, "")}.html`),
      ];
      return candidates.find((c) => existsSync(c) && statSync(c).isFile());
    };
    for (const file of htmlFiles) {
      const html = readFileSync(file, "utf8");
      const pageUrl = `/${path
        .relative(DIST, file)
        .split(path.sep)
        .join("/")
        .replace(/index\.html$/, "")}`;
      for (const m of html.matchAll(/\shref="([^"]+)"/g)) {
        const href = m[1]!.replace(/&amp;/g, "&");
        if (/^(https?:|mailto:|tel:|data:|javascript:|\/\/)/.test(href)) continue;
        const [rawPath, hash] = href.split("#") as [string, string | undefined];
        const pathname = (rawPath ?? "").split("?")[0]!;
        const targetPath =
          pathname === ""
            ? pageUrl
            : pathname.startsWith("/")
              ? pathname
              : new URL(pathname, `http://x${pageUrl}`).pathname;
        const target = resolveTarget(targetPath);
        if (!target) {
          fail("d", `${pageUrl} links ${href}: no such page.`);
          continue;
        }
        if (
          hash &&
          hash !== "_top" &&
          target.endsWith(".html") &&
          !idsOf(target).has(decodeURIComponent(hash))
        ) {
          fail("d", `${pageUrl} links ${href}: no #${hash} on that page.`);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------

const LABELS: Record<string, string> = {
  a: "(a) generated reference is stale",
  b: "(b) symbols / sidebar",
  c: "(c) snippets",
  d: "(d) internal links",
  e: "(e) JSDoc gaps in src/",
  f: "(f) JSDoc examples type-check",
};
let total = 0;
for (const note of notes) console.log(note);
for (const check of ["a", "b", "c", "e", "f", "d"]) {
  const list = failures.get(check);
  if (!list?.length) {
    if (enabled(check)) console.log(`✓ ${LABELS[check]}: ok`);
    continue;
  }
  total += list.length;
  console.log(`✗ ${LABELS[check]}: ${list.length}`);
  for (const line of list) console.log(`  - ${line}`);
}
if (total > 0) {
  console.log(`\ndocs:check failed with ${total} problem(s).`);
  process.exit(1);
}
console.log("\ndocs:check passed.");
