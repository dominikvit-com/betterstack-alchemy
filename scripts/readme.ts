#!/usr/bin/env bun
// Keeps the code blocks in README.md identical to the files they show.
//
//   bun scripts/readme.ts           rewrite every embedded block from its file (readme:sync)
//   bun scripts/readme.ts --check   fail when a block differs from its file (readme:check)
//
// A block is written in README.md as
//
//   <!-- embed: examples/readme/alchemy.run.ts -->
//   ```typescript
//   …the file's exact contents…
//   ```
//   <!-- /embed -->
//
// The files live under examples/readme/, which `bun run typecheck` covers, so
// the README's example always type-checks against the package.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const readmePath = join(root, "README.md");
const check = process.argv[2] === "--check";

const BLOCK = /<!-- embed: (\S+) -->\n```(\w*)\n([\s\S]*?)```\n<!-- \/embed -->/g;

const readme = readFileSync(readmePath, "utf8");
const problems: Array<string> = [];
let count = 0;

const next = readme.replace(BLOCK, (_block, file: string, lang: string, shown: string) => {
  count++;
  const path = join(root, file);
  if (!existsSync(path)) {
    problems.push(`${file}: embedded in README.md but the file does not exist`);
    return _block;
  }
  const actual = readFileSync(path, "utf8");
  if (shown !== actual) problems.push(`${file}: the README.md block differs from the file`);
  return `<!-- embed: ${file} -->\n\`\`\`${lang}\n${actual}\`\`\`\n<!-- /embed -->`;
});

if (count === 0) problems.push("README.md has no `<!-- embed: … -->` blocks");

if (check) {
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    console.error("Run `bun run readme:sync` to copy the files into README.md.");
    process.exit(1);
  }
  console.log(`README.md: ${count} embedded file(s) match.`);
} else {
  const missing = problems.filter((problem) => problem.includes("does not exist"));
  if (missing.length > 0 || count === 0) {
    console.error((count === 0 ? problems : missing).join("\n"));
    process.exit(1);
  }
  if (next !== readme) writeFileSync(readmePath, next);
  console.log(`README.md: ${count} embedded file(s) synced.`);
}
