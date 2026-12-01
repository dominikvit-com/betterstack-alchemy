/**
 * The documentation model of `src/`: every documented export (resources,
 * bindings, layers and reference-data lookups) read from its JSDoc and its
 * types, plus the per-resource test status read from `test/`.
 *
 * Shared by `generate.ts` (writes the reference) and `check.ts` (fails on
 * drift). Ported from Alchemy's `scripts/generate-api-reference.ts`
 * (Apache-2.0): the JSDoc layout (`### Section` + `**Example:**` blocks,
 * generator tags last) and its parser are the same; the type extraction
 * (props/attributes tables), lookup pages, status and the TypeScript 5
 * compiler API (Alchemy uses `tsrs`) are this repo's.
 */
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

/*
 * The TypeScript 5 compiler API is loaded from website/node_modules at run
 * time. The repo's own type-check runs TypeScript 7, which ships no types for
 * it, so the API is typed loosely here.
 */
declare namespace TS {
  type Node = any;
  type SourceFile = any;
  type Program = any;
  type TypeChecker = any;
  type Type = any;
  type Symbol = any;
  type Declaration = any;
  type CompilerOptions = Record<string, unknown>;
  type TypeReference = any;
}
type TypeScriptApi = any;

export const ROOT = path.resolve(import.meta.dirname, "../..");
export const WEBSITE = path.join(ROOT, "website");

/** TypeScript's JS API (5.x) from the website's dependencies: the repo's own `typescript@7` (Go) has no stable JS API yet. */
const loadTypeScript = (): TypeScriptApi => {
  const require = createRequire(path.join(WEBSITE, "package.json"));
  try {
    return require("typescript") as TypeScriptApi;
  } catch {
    throw new Error(
      "scripts/docs needs the website's dependencies: run `bun install` in website/ first.",
    );
  }
};
export const ts = loadTypeScript();

/** Namespaces documented, in sidebar order. */
export const NAMESPACES = ["Incidents", "Telemetry", "Errors", "Cloud", "Account"] as const;
export type Namespace = (typeof NAMESPACES)[number];

export type Kind = "resource" | "binding" | "layer" | "lookups" | "composite";

export interface Example {
  title: string;
  body: string;
}
export interface Section {
  title: string;
  description: string;
  examples: Example[];
}
export interface ParsedDoc {
  summary: string;
  sections: Section[];
  see: string[];
  tags: Set<string>;
  product: string;
}
export interface Member {
  name: string;
  type: string;
  optional: boolean;
  description: string;
  defaultValue?: string;
}
export interface LookupFn {
  name: string;
  signature: string;
  doc: ParsedDoc;
}
export interface Page {
  /** `Incidents.Monitor`, `Cloud.Website.Astro`, `Cloud` (lookups). */
  symbol: string;
  namespace: Namespace;
  /** Path segments under `/reference/` (lowercase). */
  slug: string;
  kind: Kind;
  typeId?: string;
  /** Repo-relative source file. */
  source: string;
  doc: ParsedDoc;
  props?: Member[];
  attributes?: Member[];
  lookupProps?: Member[];
  lookups?: LookupFn[];
  status?: Status;
  /** ISO date of the last run of this symbol against the real API that passed (`spec/live-runs.json`). */
  ranLive?: string;
}

export interface Status {
  /** Repo-relative test file, if any. */
  testFile?: string;
  /** `live` (the lifecycle runs against the real API under `test:live`), `gated`, `offline-only`, `untested`. */
  live: "live" | "gated" | "offline-only" | "untested";
  /** Why live is gated or off, in one short phrase. */
  reason?: string;
  /** The env flag that turns the gated lifecycle on. */
  flag?: string;
  /** `spec/catalog.json`'s status, only when it disagrees with `live` (see `catalogDisagreements`). */
  catalog?: string;
}

// ---------------------------------------------------------------------------
// JSDoc
// ---------------------------------------------------------------------------

const rawJsDoc = (node: TS.Node, source: TS.SourceFile): string => {
  const ranges = ts.getLeadingCommentRanges(source.text, node.getFullStart()) ?? [];
  const docs = ranges
    .map((r: any) => source.text.slice(r.pos, r.end))
    .filter((c: any) => c.startsWith("/**"));
  return docs.at(-1) ?? "";
};

const commentLines = (raw: string): string[] =>
  raw
    .replace(/^\/\*\*/, "")
    .replace(/\*\/$/, "")
    .split("\n")
    .map((line) => line.replace(/^\s*\* ?/, ""));

/** Parse a JSDoc block into summary, `### Section` / `**Example:**` blocks and tags. */
export const parseJsDoc = (raw: string): ParsedDoc => {
  const summary: string[] = [];
  const sections: Section[] = [];
  const see: string[] = [];
  const tags = new Set<string>();
  let product = "";
  let sawStructure = false;
  let section: Section | undefined;
  let example: Example | undefined;
  let sectionDesc: string[] = [];
  let inFence = false;
  let inSee = false;

  const flushExample = () => {
    if (!example) return;
    example.body = example.body.trim();
    if (!section) {
      section = { title: "Examples", description: "", examples: [] };
      sections.push(section);
    }
    section.examples.push(example);
    example = undefined;
  };
  const flushDesc = () => {
    if (section && sectionDesc.length > 0 && !section.description) {
      section.description = sectionDesc.join("\n").trim();
    }
    sectionDesc = [];
  };

  for (const line of commentLines(raw)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) inFence = !inFence;
    const fenceStart = trimmed.startsWith("```") && inFence;
    if (!inFence || fenceStart) {
      const heading = fenceStart ? null : trimmed.match(/^###\s+(.+)$/);
      if (heading) {
        inSee = false;
        sawStructure = true;
        flushExample();
        flushDesc();
        section = { title: heading[1]!.trim(), description: "", examples: [] };
        sections.push(section);
        continue;
      }
      const ex = fenceStart ? null : trimmed.match(/^\*\*Example:\*\*\s*(.*)$/);
      if (ex) {
        inSee = false;
        sawStructure = true;
        flushDesc();
        flushExample();
        example = { title: ex[1]!.trim() || "Example", body: "" };
        continue;
      }
      const tag = fenceStart ? null : trimmed.match(/^@(\w+)\s*(.*)$/);
      if (tag) {
        inSee = false;
        const [, name, rest] = tag;
        const value = (rest ?? "").trim();
        tags.add(name!);
        if (name === "see" && value) {
          see.push(value);
          inSee = true;
        }
        if ((name === "product" || name === "label") && value) product = value;
        if (["resource", "binding", "layer", "category", "product"].includes(name!))
          sawStructure = true;
        continue;
      }
      if (inSee && trimmed !== "" && !example) {
        see[see.length - 1] += ` ${trimmed}`;
        continue;
      }
      if (trimmed === "") inSee = false;
    }
    if (example) example.body += `${line}\n`;
    else if (!sawStructure) summary.push(line);
    else if (section) sectionDesc.push(line);
  }
  flushDesc();
  flushExample();
  return { summary: summary.join("\n").trim(), sections, see, tags, product };
};

// ---------------------------------------------------------------------------
// Types → tables
// ---------------------------------------------------------------------------

const MAX_TYPE = 160;

const renderType = (checker: TS.TypeChecker, type: TS.Type, depth = 0): string => {
  if (depth > 3) return checker.typeToString(type);
  if (type.isUnion()) {
    const parts: string[] = [];
    for (const member of type.types) {
      if (member.flags & ts.TypeFlags.Undefined) continue;
      // `string & {}` keeps a literal union open: show it as `string`.
      const text =
        member.isIntersection() && member.types.some((t: any) => t.flags & ts.TypeFlags.String)
          ? "string"
          : member.isIntersection() && member.types.some((t: any) => t.flags & ts.TypeFlags.Number)
            ? "number"
            : renderType(checker, member, depth + 1);
      if (!parts.includes(text)) parts.push(text);
    }
    // `true | false` reads as boolean.
    const t = parts.indexOf("true");
    const f = parts.indexOf("false");
    if (t !== -1 && f !== -1) {
      parts.splice(Math.max(t, f), 1);
      parts.splice(Math.min(t, f), 1, "boolean");
    }
    // Literals first (numbers ascending), then wider types, `null` last.
    const rank = (t: string) =>
      /^-?\d/.test(t) ? 0 : t.startsWith('"') ? 1 : t === "null" ? 3 : 2;
    const ordered = parts
      .map((t, i) => ({ t, i }))
      .sort(
        (a, b) =>
          rank(a.t) - rank(b.t) || (rank(a.t) === 0 ? Number(a.t) - Number(b.t) : a.i - b.i),
      )
      .map((x) => x.t);
    return ordered.join(" | ");
  }
  if (checker.isArrayType(type)) {
    const [element] = checker.getTypeArguments(type as TS.TypeReference);
    if (element) {
      const inner = renderType(checker, element, depth + 1);
      return inner.includes(" ") ? `Array<${inner}>` : `${inner}[]`;
    }
  }
  return checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation);
};

const clip = (text: string) => (text.length > MAX_TYPE ? `${text.slice(0, MAX_TYPE - 1)}…` : text);

const symbolDoc = (checker: TS.TypeChecker, symbol: TS.Symbol): { text: string; def?: string } => {
  const text = ts.displayPartsToString(symbol.getDocumentationComment(checker)).trim();
  const def = symbol
    .getJsDocTags(checker)
    .find((t: any) => t.name === "default")
    ?.text?.map((p: any) => p.text)
    .join("")
    .trim();
  return { text, def: def || undefined };
};

const membersOf = (checker: TS.TypeChecker, decl: TS.Declaration): Member[] => {
  const type = checker.getTypeAtLocation(decl);
  return checker
    .getPropertiesOfType(type)
    .map((symbol: any) => {
      const propType = checker.getTypeOfSymbolAtLocation(symbol, decl);
      const { text, def } = symbolDoc(checker, symbol);
      return {
        name: symbol.getName(),
        type: clip(renderType(checker, propType)),
        optional: (symbol.flags & ts.SymbolFlags.Optional) !== 0,
        description: text,
        defaultValue: def,
      };
    })
    .sort(
      (a: any, b: any) => Number(a.optional) - Number(b.optional) || a.name.localeCompare(b.name),
    );
};

// ---------------------------------------------------------------------------
// The program
// ---------------------------------------------------------------------------

const walk = (dir: string): string[] =>
  readdirSync(dir)
    .sort()
    .flatMap((entry) => {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) return walk(full);
      return entry.endsWith(".ts") && !entry.endsWith(".d.ts") ? [full] : [];
    });

export const createProgram = (): TS.Program => {
  const configPath = path.join(ROOT, "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, ROOT);
  const options: TS.CompilerOptions = { ...parsed.options, noEmit: true };
  // TS 5 does not know every TS 7 option; drop what it rejects.
  delete (options as Record<string, unknown>).rewriteRelativeImportExtensions;
  return ts.createProgram({
    rootNames: [path.join(ROOT, "src/index.ts"), ...walk(path.join(ROOT, "src"))],
    options,
  });
};

const rel = (file: string) => path.relative(ROOT, file).split(path.sep).join("/");

/** Namespace of a source file, or undefined when it is not in a documented namespace directory. */
export const namespaceOf = (file: string): Namespace | undefined => {
  const parts = rel(file).split("/");
  if (parts[0] !== "src") return undefined;
  return NAMESPACES.find((ns) => ns === parts[1]);
};

const isExported = (node: TS.Node) =>
  ts.canHaveModifiers(node) &&
  (ts.getModifiers(node) ?? []).some((m: any) => m.kind === ts.SyntaxKind.ExportKeyword);

const findInterface = (source: TS.SourceFile, name: string): TS.Declaration | undefined => {
  let found: TS.Declaration | undefined;
  source.forEachChild((node: any) => {
    if (
      (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) &&
      node.name.text === name
    ) {
      found = node;
    }
  });
  return found;
};

const firstSignatureLine = (node: TS.Node, source: TS.SourceFile): string => {
  const text = node.getText(source);
  const body = text.indexOf("=>");
  const brace = text.indexOf("{");
  const cut = [body, brace].filter((i) => i > 0);
  const head = cut.length ? text.slice(0, Math.min(...cut)) : text;
  return head
    .replace(/^export\s+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\s*=\s*Effect\.fn\(.*$/, "")
    .slice(0, 240);
};

const LOOKUP_FILES = new Set(["Reference.ts", "Catalog.ts"]);

/**
 * The last dated live run per symbol, from the hand-maintained `spec/live-runs.json`: its
 * `symbols`, plus every resource of the `liveRowsOf` namespaces whose status is `live`.
 */
const readLiveRuns = (): ((symbol: string, status: Status | undefined) => string | undefined) => {
  const file = path.join(ROOT, "spec/live-runs.json");
  if (!existsSync(file)) return () => undefined;
  const { runs } = JSON.parse(readFileSync(file, "utf8")) as {
    runs: { date: string; symbols?: string[]; liveRowsOf?: string[] }[];
  };
  return (symbol, status) =>
    runs
      .filter(
        (run) =>
          (run.symbols ?? []).includes(symbol) ||
          (status?.live === "live" && (run.liveRowsOf ?? []).includes(symbol.split(".")[0]!)),
      )
      .map((run) => run.date)
      .sort()
      .at(-1);
};

/** Collect every documented page from the program. */
export const collectPages = (program: TS.Program): Page[] => {
  const checker = program.getTypeChecker();
  const pages: Page[] = [];
  const statuses = readStatuses();
  const ranLive = readLiveRuns();

  for (const source of program.getSourceFiles()) {
    const ns = namespaceOf(source.fileName);
    if (!ns) continue;
    const file = rel(source.fileName);
    const base = path.basename(source.fileName);
    if (file.includes("/internal/")) continue;

    if (LOOKUP_FILES.has(base)) {
      const lookups: LookupFn[] = [];
      source.forEachChild((node: any) => {
        if (!isExported(node)) return;
        let name: string | undefined;
        if (ts.isFunctionDeclaration(node) && node.name) name = node.name.text;
        if (ts.isVariableStatement(node)) {
          const decl = node.declarationList.declarations[0];
          if (decl && ts.isIdentifier(decl.name) && decl.initializer) {
            const init = decl.initializer;
            const isFn =
              ts.isArrowFunction(init) ||
              ts.isFunctionExpression(init) ||
              (ts.isCallExpression(init) && /Effect\.fn/.test(init.expression.getText(source)));
            if (isFn) name = decl.name.text;
          }
        }
        if (!name) return;
        lookups.push({
          name,
          signature: firstSignatureLine(node, source),
          doc: parseJsDoc(rawJsDoc(node, source)),
        });
      });
      if (lookups.length === 0) continue;
      const moduleDoc = parseJsDoc(rawJsDoc(source.statements[0]!, source));
      pages.push({
        symbol: `${ns}.${base.replace(/\.ts$/, "")}`,
        namespace: ns,
        slug: `${ns.toLowerCase()}/${base.replace(/\.ts$/, "").toLowerCase()}`,
        kind: "lookups",
        source: file,
        doc: moduleDoc,
        lookups: lookups.sort((a, b) => a.name.localeCompare(b.name)),
      });
      continue;
    }

    // The JSDoc may sit on the `export const X = …` or on its `export interface X`.
    const initializers = new Map<string, string>();
    source.forEachChild((node: any) => {
      if (!ts.isVariableStatement(node)) return;
      const decl = node.declarationList.declarations[0];
      if (decl && ts.isIdentifier(decl.name) && decl.initializer) {
        initializers.set(decl.name.text, decl.initializer.getText(source));
      }
    });
    const seen = new Set<string>();
    source.forEachChild((node: any) => {
      if (!isExported(node)) return;
      const isDecl = ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node);
      if (!ts.isVariableStatement(node) && !isDecl) return;
      const decl = isDecl ? node : node.declarationList.declarations[0];
      if (!decl || !ts.isIdentifier(decl.name)) return;
      if (seen.has(decl.name.text)) return;
      const doc = parseJsDoc(rawJsDoc(node, source));
      const kind: Kind | undefined = doc.tags.has("resource")
        ? "resource"
        : doc.tags.has("binding")
          ? "binding"
          : doc.tags.has("layer")
            ? "layer"
            : undefined;
      if (!kind) return;
      const name = decl.name.text;
      seen.add(name);
      const sub = path.dirname(file).split("/").slice(2); // e.g. ["Website"]
      const symbol = [ns, ...sub, name].join(".");
      const init = initializers.get(name) ?? "";
      const typeId = init.match(/["'](BetterStack\.[A-Za-z.]+)["']/)?.[1];
      const props = findInterface(source, `${name}Props`);
      const attrs = findInterface(source, `${name}Attributes`);
      const lookup = findInterface(source, `${name}Lookup`);
      const isComposite = kind === "resource" && !typeId;
      pages.push({
        symbol,
        namespace: ns,
        slug: [ns, ...sub, name].join("/").toLowerCase(),
        kind: isComposite ? "composite" : kind,
        typeId,
        source: file,
        doc,
        props: props ? membersOf(checker, props) : undefined,
        attributes: attrs ? membersOf(checker, attrs) : undefined,
        lookupProps: lookup ? membersOf(checker, lookup) : undefined,
        status: statuses.get(`${[ns, ...sub].join("/")}/${name}`),
        ranLive: ranLive(symbol, statuses.get(`${[ns, ...sub].join("/")}/${name}`)),
      });
    });
  }
  return pages.sort((a, b) => a.slug.localeCompare(b.slug));
};

// ---------------------------------------------------------------------------
// Undocumented exports (for the check)
// ---------------------------------------------------------------------------

/**
 * Every resource and binding declared in `src/<Namespace>/`, found from the
 * code rather than the JSDoc tags: `Resource<…>("BetterStack.…")`,
 * `Binding.Service<…>(…)`, and composites (`Cloud.Website.*`) exported from a
 * namespace index. A declaration with no page is a missing JSDoc tag.
 */
export const declaredSymbols = (
  program: TS.Program,
): { symbol: string; source: string; kind: string }[] => {
  const out: { symbol: string; source: string; kind: string }[] = [];
  for (const source of program.getSourceFiles()) {
    const ns = namespaceOf(source.fileName);
    if (!ns) continue;
    const file = rel(source.fileName);
    if (file.includes("/internal/")) continue;
    const sub = path.dirname(file).split("/").slice(2);
    source.forEachChild((node: any) => {
      if (!isExported(node) || !ts.isVariableStatement(node)) return;
      const decl = node.declarationList.declarations[0];
      if (!decl || !ts.isIdentifier(decl.name) || !decl.initializer) return;
      const init = decl.initializer.getText(source);
      const name = decl.name.text;
      const symbol = [ns, ...sub, name].join(".");
      if (/^Resource<\w+>\(\s*["']BetterStack\./.test(init))
        out.push({ symbol, source: file, kind: "resource" });
      else if (/^Binding\.(Service|Policy)</.test(init))
        out.push({ symbol, source: file, kind: "binding" });
      else if (sub[0] === "Website" && init.startsWith("(id: string, props"))
        out.push({ symbol, source: file, kind: "composite" });
    });
  }
  return out.sort((a, b) => a.symbol.localeCompare(b.symbol));
};

/** Every name exported by the package's public namespaces (`Incidents.Monitor`, `Cloud.Website.Astro`, …). */
export const exportedNames = (program: TS.Program): Set<string> => {
  const checker = program.getTypeChecker();
  const index = program.getSourceFile(path.join(ROOT, "src/index.ts"));
  const names = new Set<string>();
  if (!index) return names;
  const moduleSymbol = checker.getSymbolAtLocation(index);
  if (!moduleSymbol) return names;
  const visit = (symbol: TS.Symbol, prefix: string, depth: number) => {
    for (const exp of checker.getExportsOfModule(symbol)) {
      const name = prefix ? `${prefix}.${exp.getName()}` : exp.getName();
      names.add(name);
      if (depth > 2) continue;
      const target = exp.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exp) : exp;
      if (
        target.flags & ts.SymbolFlags.ValueModule ||
        target.flags & ts.SymbolFlags.NamespaceModule
      ) {
        visit(target, name, depth + 1);
      }
    }
  };
  visit(moduleSymbol, "", 0);
  return names;
};

// ---------------------------------------------------------------------------
// Test status
// ---------------------------------------------------------------------------

/** Plan- and cost-gates read from the test files, with the reader-facing reason. */
const GATES: Record<string, string> = {
  BETTERSTACK_TEST_PAID_INTEGRATIONS: "the test account's plan refuses this integration",
  BETTERSTACK_TEST_ESCALATION_POLICIES: "escalation policies need a paid plan",
  BETTERSTACK_TEST_ON_CALL_SCHEDULES: "on-call schedules need a paid plan",
  BETTERSTACK_TEST_CATALOG: "the catalog needs a paid plan",
  BETTERSTACK_TEST_CLOUD_BILLABLE: "it bills; live runs need the owner's go-ahead",
  BETTERSTACK_TEST_CLOUD_SERVER: "one shared server per live run (it bills)",
};

/** `spec/catalog.json`'s derived `status` per `<Namespace>.<Name>` (the same value `spec/CATALOG.md` shows). */
const readCatalogStatuses = (): Map<string, string> => {
  const file = path.join(ROOT, "spec/catalog.json");
  const map = new Map<string, string>();
  if (!existsSync(file)) return map;
  const catalog = JSON.parse(readFileSync(file, "utf8")) as {
    resources: { namespace: string; name: string; status: string }[];
  };
  for (const r of catalog.resources) map.set(`${r.namespace}.${r.name}`, r.status);
  return map;
};

/** Symbols the shared live server suite (`test/Cloud/live/*.live.test.ts`) deploys. */
const sharedSuiteSymbols = (): Set<string> => {
  const dir = path.join(ROOT, "test/Cloud/live");
  const out = new Set<string>();
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".live.test.ts") && f !== "shared.ts") continue;
    const text = readFileSync(path.join(dir, f), "utf8");
    for (const m of text.matchAll(/BetterStack\.(Cloud(?:\.Website)?\.[A-Z]\w*)/g)) out.add(m[1]!);
  }
  return out;
};

/**
 * Resources whose status on the site differs from `spec/catalog.json`'s derived `status`
 * (symbol → the catalog's value), filled by `collectPages`. `docs:check` (b) fails on one that
 * isn't in its reviewed list, and the status table shows the catalog's value on the row.
 */
export const catalogDisagreements = new Map<string, string>();

const readStatuses = (): Map<string, Status> => {
  const map = new Map<string, Status>();
  const catalog = readCatalogStatuses();
  const shared = sharedSuiteSymbols();
  const testRoot = path.join(ROOT, "test");
  for (const ns of NAMESPACES) {
    const dir = path.join(testRoot, ns);
    if (!existsSync(dir)) continue;
    for (const file of walk(dir)) {
      if (!file.endsWith(".test.ts") || file.includes(`${path.sep}live${path.sep}`)) continue;
      const name = path.basename(file).replace(/\.(local\.|types\.)?test\.ts$/, "");
      const sub = path.relative(dir, path.dirname(file)).split(path.sep).filter(Boolean);
      const key = [ns, ...sub, name].join("/");
      if (map.has(key) && /\.(local|types)\.test\.ts$/.test(file)) continue;
      const symbol = [ns, ...sub, name].join(".");
      map.set(
        key,
        resolveStatus({
          ns,
          text: readFileSync(file, "utf8"),
          file: rel(file),
          catalog: catalog.get(symbol),
          inSharedSuite: shared.has(symbol),
        }),
      );
    }
  }
  // Where the tree proves `spec/catalog.json` wrong (see `resolveStatus`), say so: the
  // catalog's `deriveStatus` (`scripts/spec/lib.ts`) is the one to fix.
  const CATEGORY: Record<string, Status["live"]> = {
    "tested-live": "live",
    "tested-offline": "offline-only",
    "blocked: notifies": "offline-only",
    "blocked: plan": "gated",
    "blocked: cost": "gated",
  };
  for (const [key, status] of map) {
    const symbol = key.split("/").join(".");
    const listed = catalog.get(symbol);
    if (listed !== undefined && CATEGORY[listed] !== status.live) {
      catalogDisagreements.set(symbol, listed);
      map.set(key, { ...status, catalog: listed });
    }
  }
  // Composites with no test file of their own that the shared suite deploys (`Cloud.Website.StaticSite`).
  for (const symbol of shared) {
    const key = symbol.split(".").join("/");
    if (key.startsWith("Cloud/Website/") && !map.has(key)) {
      map.set(key, sharedServerStatus("test/Cloud/live/SharedServer.live.test.ts"));
    }
  }
  return map;
};

/** The first gate flag a test file reads (`process.env.BETTERSTACK_TEST_X`), if any. */
const flagIn = (text: string, flags: readonly string[]): string | undefined =>
  flags.find((flag) => new RegExp(`\\b${flag}\\b`).test(text));

const PLAN_FLAGS = [
  "BETTERSTACK_TEST_PAID_INTEGRATIONS",
  "BETTERSTACK_TEST_ESCALATION_POLICIES",
  "BETTERSTACK_TEST_ON_CALL_SCHEDULES",
  "BETTERSTACK_TEST_CATALOG",
] as const;

/**
 * A resource's status on `/compatibility/` and its reference page. The
 * category is `spec/catalog.json`'s derived `status` (`scripts/spec/lib.ts`
 * `deriveStatus`), so the site and `spec/CATALOG.md` say the same thing; the
 * test file only supplies the reason and the flag. One exception, where the
 * test file proves the catalog's reading wrong: a `run` helper whose
 * `skipIf(…)` has a `mode !== "offline"` disjunct never runs live, whatever
 * else it checks (`Cloud.Snapshot`: `mode !== "offline" || !enabled.cloudBillable`),
 * so such a resource is offline-only unless the shared server suite deploys it.
 * Symbols the catalog doesn't list (`Cloud.Service`, `Cloud.Website.*`) fall
 * back to the test file and the shared suite.
 */
export const resolveStatus = (input: {
  ns: Namespace;
  text: string;
  file: string;
  catalog: string | undefined;
  inSharedSuite: boolean;
}): Status => {
  const { ns, text, file, catalog, inSharedSuite } = input;
  const own = statusOf(ns, text, file);
  const neverLive = own.live === "offline-only";
  const sharedServer = sharedServerStatus(file);
  switch (catalog) {
    case "tested-live":
      return { testFile: file, live: "live" };
    case "tested-offline":
      if (inSharedSuite) return sharedServer;
      return {
        testFile: file,
        live: "offline-only",
        reason: own.reason ?? "the lifecycle runs against the offline mock only",
      };
    case "blocked: notifies":
      return { testFile: file, live: "offline-only", reason: own.reason ?? GATES_NOTIFIES };
    case "blocked: cost": {
      if (inSharedSuite && neverLive) return sharedServer;
      if (neverLive) return own;
      return own.live === "gated"
        ? own
        : {
            testFile: file,
            live: "gated",
            reason: GATES.BETTERSTACK_TEST_CLOUD_BILLABLE,
            flag: "BETTERSTACK_TEST_CLOUD_BILLABLE",
          };
    }
    case "blocked: plan": {
      const flag = flagIn(text, PLAN_FLAGS) ?? "BETTERSTACK_TEST_PAID_INTEGRATIONS";
      const why = GATES[flag] ?? "gated by the test account's plan";
      // The main lifecycle is free and runs live; only cases behind the flag are gated.
      const lifecycleGated =
        new RegExp(`\\b${flag}\\b`).test(text.match(RUN_LINE)?.[1] ?? "") ||
        /\bgated\b/.test(text.match(RUN_LINE)?.[1] ?? "") ||
        own.live === "gated";
      return {
        testFile: file,
        live: "gated",
        reason: lifecycleGated
          ? why
          : `the main lifecycle runs live, but the cases that need it are gated: ${why}`,
        flag,
      };
    }
    case undefined:
      if (inSharedSuite && neverLive) return sharedServer;
      return own;
    default:
      return { testFile: file, live: "untested" };
  }
};

/** Deployed by the shared live server suite (`BETTERSTACK_TEST_CLOUD_SERVER=1`), whatever its own test file does. */
const sharedServerStatus = (file: string): Status => ({
  testFile: file,
  live: "gated",
  reason:
    "it runs live only in the shared server suite (test/Cloud/live), one billed server per run",
  flag: "BETTERSTACK_TEST_CLOUD_SERVER",
});

const GATES_NOTIFIES = "creating teams and inviting people is not reversible from a test";
const RUN_LINE = /const run\s*=\s*test\.provider\.skipIf\(([^\n;]*)\)/;

/**
 * Status from the test file's gates. File-level gates are the ones the
 * file's `run` helper checks (`const run = test.provider.skipIf(…)`).
 */
export const statusOf = (ns: Namespace, text: string, file: string): Status => {
  if (ns === "Account") {
    return {
      testFile: file,
      live: "offline-only",
      reason: "creating teams and inviting people is not reversible from a test",
    };
  }
  const runLine = text.match(/const run\s*=\s*test\.provider\.skipIf\(([^\n;]*)\)/)?.[1] ?? "";
  // `skipIf(mode !== "offline" || …)` skips every live run, whatever else it
  // checks (Cloud.Snapshot: `mode !== "offline" || !enabled.cloudBillable`).
  const disjuncts = runLine.split("||").map((d) => d.trim());
  if (disjuncts.some((d) => /^mode\s*!==\s*"offline"$/.test(d))) {
    return {
      testFile: file,
      live: "offline-only",
      reason: "the lifecycle runs against the offline mock only",
    };
  }
  if (/enabled\.cloudBillable/.test(runLine)) {
    return {
      testFile: file,
      live: "gated",
      reason: GATES.BETTERSTACK_TEST_CLOUD_BILLABLE,
      flag: "BETTERSTACK_TEST_CLOUD_BILLABLE",
    };
  }
  if (/enabled\.cloudServer/.test(runLine)) {
    return {
      testFile: file,
      live: "gated",
      reason: GATES.BETTERSTACK_TEST_CLOUD_SERVER,
      flag: "BETTERSTACK_TEST_CLOUD_SERVER",
    };
  }
  // A gate variable (`const paid = mode === "offline" || process.env.X === "1"`) used by `run`.
  for (const m of text.matchAll(
    /const (\w+)\s*=\s*mode === "offline" \|\| process\.env\.(BETTERSTACK_TEST_\w+) === "1"/g,
  )) {
    const [, variable, flag] = m;
    if (new RegExp(`\\b${variable}\\b`).test(runLine)) {
      return {
        testFile: file,
        live: "gated",
        reason: GATES[flag!] ?? "gated by the test account's plan",
        flag,
      };
    }
  }
  for (const m of text.matchAll(/process\.env\.(BETTERSTACK_TEST_\w+) === "1"/g)) {
    const flag = m[1]!;
    if (runLine.includes(flag)) {
      return {
        testFile: file,
        live: "gated",
        reason: GATES[flag] ?? "gated by the test account's plan",
        flag,
      };
    }
  }
  return { testFile: file, live: "live" };
};
