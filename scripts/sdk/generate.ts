#!/usr/bin/env bun
/**
 * generate -- the Smithy models `convert.ts` produces -> the Effect SDK in
 * `src/sdk/services/<api>.ts` + `src/sdk/services/index.ts`.
 *
 * The compiler is distilled's own (`generateService` in
 * `packages/dev/src/codegen/generator.ts`) with this SDK's `SdkSpec`, and the
 * module passes distilled's `runGeneratorCli` runs after it (PURE marks,
 * schema dedupe, privatize, chunk, table, Latin-1), then `oxfmt`. That CLI
 * itself is not used: it needs `@effect/platform-node` and stamps a
 * `distilled.generatedAt` date into package.json, which would make two runs
 * differ. Everything else is the same pipeline.
 *
 *   bun run sdk:generate          # bun scripts/sdk/generate.ts
 *   DISTILLED_DIR=/path/to/distilled bun run sdk:generate
 *
 * Deterministic: the same specs and patches give byte-identical output.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { APIS, RESPONSE_ENVELOPE_TRAIT } from "./apis.ts";
import { codegen, root } from "./distilled.ts";

const { generateService } = await codegen("generator");
const { ERROR_MATCHERS_TRAIT, NULLABLE_TRAIT, RAW_RESPONSE_TRAIT } = await codegen("openapi");
const { collectModels } = await codegen("models");
const { inheritServiceErrors } = await codegen("operations");
const { annotateNestedCalls } = await codegen("pure");
const { dedupeSchemas } = await codegen("dedupe");
const { privatizeSchemas, typeOnlyNamespaceImports } = await codegen("privatize");
const { chunkSchemas } = await codegen("chunk");
const { tableSchemas } = await codegen("table");
const { toLatin1 } = await codegen("latin1");
const { barrel } = await codegen("emit");
const { camel, lowerFirst } = await codegen("naming");

const SENSITIVE_TRAIT = "smithy.api#sensitive";
const outDir = path.join(root, "src/sdk/services");
const smithyDir = path.join(root, ".generated-specs");

/** `incidents` -> `Incidents` (protocol const prefix). */
const protocolOf = (api: string): string => {
  const entry = APIS.find((a) => a.name === api);
  if (entry === undefined) throw new Error(`model for unknown API "${api}"`);
  return `${entry.serviceName}Protocol`;
};

/**
 * The names an API's operations are declared with (`../protocol.ts`,
 * `../errors.ts`). The management APIs share `Credentials`; the data plane
 * has its own: `ingest` sends with `IngestCredentials`, `heartbeat` needs
 * only an HTTP client.
 */
const declFor = (api: string) => {
  const prefix = api === "ingest" ? "Ingest" : api === "heartbeat" ? "Heartbeat" : "BetterStack";
  return {
    contextType: `${prefix}OpContext`,
    commonErrorType: `${prefix}OpError`,
    serviceErrors: api === "ingest" ? "IngestServiceErrors" : "BetterStackServiceErrors",
    protocol: protocolOf(api),
    retry: "Retry.Retry",
  };
};

/** The SdkSpec for one API's model. */
const specFor = (api: string, specFile: string) => ({
  nullableTrait: NULLABLE_TRAIT,
  errorMatchersTrait: ERROR_MATCHERS_TRAIT,

  // snake_case on the wire, camelCase in TypeScript; the generated schemas
  // carry the wire name (`T.Body("check_frequency")`, `T.Query("team_id")`).
  memberName: (name: string) => lowerFirst(camel(name)),

  extraBindings: [
    {
      // Sole member of a synthesized wrapper for bare array/scalar response
      // bodies: as the response's only member, the response IS the payload.
      trait: RAW_RESPONSE_TRAIT,
      binding: "rawResponse",
      pipe: "T.RawResponse()",
      rootPipe: "T.RawResponseRoot()",
    },
  ],

  // Secrets (`x-sensitive`, name patterns, patches): `Redacted` on the way
  // out, `string | Redacted` accepted on the way in.
  memberTraitPipes: {
    [SENSITIVE_TRAIT]: "T.SensitiveValue",
  },
  memberTsType: (m: any) =>
    SENSITIVE_TRAIT in m.traits
      ? `string | Redacted.Redacted<string>${m.nullable ? " | null" : ""}`
      : undefined,

  // `oneOf` values are plain alternatives: the TS type is the case union and
  // the schema stays opaque.
  union: ({ name, caseTargets, tsRef }: any) => [
    `export type ${name} = ${caseTargets.map(tsRef).join(" | ") || "unknown"};`,
    `export const ${name} = /*@__PURE__*/ S.Unknown as any as S.Schema<${name}>;\n`,
  ],

  // The input of an enveloped operation carries its envelope for the protocol.
  structPipes: (ctx: any) => [
    ...(ctx.httpTrait ? [`T.Http(${JSON.stringify(ctx.httpTrait)})`] : []),
    ...(ctx.opTraits?.[RESPONSE_ENVELOPE_TRAIT]
      ? [`T.ResponseEnvelope(${JSON.stringify(ctx.opTraits[RESPONSE_ENVELOPE_TRAIT])})`]
      : []),
  ],

  // Lists answer either a next-page URL (`pagination.next`) or a total
  // (`meta.total`, Cloud); convert puts the one it found in `outputToken`.
  paginationProfiles: {
    nextPage: {
      strategy: "paginateNextPage",
      requires: () => ["inputToken", "outputToken", "items"],
      itemsFallback: "",
    },
    pageTotal: {
      strategy: "paginatePageTotal",
      requires: () => ["inputToken", "outputToken", "items"],
      itemsFallback: "",
    },
  },
  paginationProfileFor: (trait: any) =>
    String(trait?.outputToken ?? "").endsWith(".next") ? "nextPage" : "pageTotal",

  sourceNote: specFile,

  operationDecl: declFor(api),

  // `effect/Redacted` is only referenced by modules with sensitive members.
  postProcess: (code: string) =>
    code.includes("Redacted.Redacted<")
      ? code.replace(
          `import * as S from "@distilled.cloud/core/schema-lite";`,
          `import * as S from "@distilled.cloud/core/schema-lite";\nimport * as Redacted from "effect/Redacted";`,
        )
      : code,
});

// ---------------------------------------------------------------------------

console.log("⚙️  generate");
const models = await collectModels(() => import("./convert.ts"));
fs.mkdirSync(outDir, { recursive: true });

const written: string[] = [];
let totalOps = 0;
const entries = [...models.entries()]
  .filter(([file]) => path.dirname(file) === smithyDir)
  .sort(([a], [b]) => a.localeCompare(b));
if (entries.length === 0) throw new Error("convert produced no models");

for (const [file, text] of entries) {
  const api = path.basename(file, ".json");
  const model = JSON.parse(text);
  inheritServiceErrors(model.shapes ?? {});
  const specFile = APIS.find((a) => a.name === api)?.spec ?? api;
  const { code: raw, operations } = generateService(model, specFor(api, specFile));
  const name = `${api}.ts`;
  const marked = annotateNestedCalls(raw, name);
  const code = toLatin1(
    typeOnlyNamespaceImports(
      tableSchemas(
        chunkSchemas(privatizeSchemas(dedupeSchemas(marked, name).code, name).code, name).code,
        name,
      ).code,
      name,
    ),
    name,
  );
  // The banner names this script, and a blank line keeps the import sorter
  // from moving it below the first imports.
  const banner = `// AUTO-GENERATED by scripts/sdk/generate.ts (distilled codegen) from ${specFile}. Do not edit.\n\n`;
  const body = code.replace(/^\/\/ AUTO-GENERATED by scripts\/generate\.ts[^\n]*\n/, "");
  if (body === code) throw new Error(`${name}: the generator's banner moved; update generate.ts`);
  fs.writeFileSync(path.join(outDir, name), banner + body);
  written.push(api);
  totalOps += operations;
  console.log(`   ✅ ${api}: ${operations} operations`);
}

// The barrel: one namespace per API. Modules for APIs whose spec went away are removed.
fs.writeFileSync(
  path.join(outDir, "index.ts"),
  barrel(
    "// AUTO-GENERATED by scripts/sdk/generate.ts. Do not edit.\n",
    written.map((api) => ({ name: api, path: `./${api}.ts` })),
  ),
);
for (const name of fs.readdirSync(outDir)) {
  if (name === "index.ts" || !name.endsWith(".ts")) continue;
  if (!written.includes(name.replace(/\.ts$/, ""))) {
    fs.rmSync(path.join(outDir, name));
    console.log(`   removed src/sdk/services/${name}`);
  }
}

const oxfmt = path.join(root, "node_modules/.bin/oxfmt");
const formatted = spawnSync(oxfmt, [outDir], { cwd: root, stdio: "inherit" });
if (formatted.status !== 0) throw new Error(`oxfmt exited with ${formatted.status}`);

console.log(`\n✅ Generated ${totalOps} operations across ${written.length} modules.`);
