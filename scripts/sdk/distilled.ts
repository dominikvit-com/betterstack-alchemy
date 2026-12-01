/**
 * Loads distilled's code generator (`@distilled.cloud/dev`, never published)
 * from a distilled checkout at dev time.
 *
 * The checkout is `$DISTILLED_DIR`, default `../refs/distilled` (relative to
 * the repo root). Its `packages/dev/src` is mirrored into this repo's
 * `node_modules/.cache/distilled-dev/src` (gitignored) and imported from
 * there, so the generator's own imports (`effect`, `@distilled.cloud/core`,
 * `rolldown`) resolve to the versions THIS repo installs -- the published
 * runtime the generated code compiles against -- and the checkout needs no
 * install and is never written to.
 *
 * The mirror is refreshed on every run (only changed files are rewritten), so
 * it always matches the checkout.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export const root = path.resolve(import.meta.dirname, "../..");
export const distilledDir = path.resolve(root, process.env.DISTILLED_DIR ?? "../refs/distilled");
const source = path.join(distilledDir, "packages/dev/src");
const mirror = path.join(root, "node_modules/.cache/distilled-dev/src");

if (!fs.existsSync(path.join(source, "codegen/generator.ts"))) {
  throw new Error(
    `distilled's codegen not found under ${source} -- clone alchemy-run/distilled to ../refs/distilled or set DISTILLED_DIR`,
  );
}

const sync = (from: string, to: string): void => {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) {
      sync(src, dst);
    } else if (entry.isFile()) {
      const content = fs.readFileSync(src);
      if (!fs.existsSync(dst) || !fs.readFileSync(dst).equals(content)) {
        fs.writeFileSync(dst, content);
      }
    }
  }
};
sync(source, mirror);

/** A module of distilled's codegen (`packages/dev/src/codegen/<name>.ts`). */
export const codegen = (name: string): Promise<any> =>
  import(path.join(mirror, "codegen", `${name}.ts`));
