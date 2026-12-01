// The site's "build": copy `site/` to `dist/`. Stands in for `hugo --minify`,
// `npm run build`, … `dist/` is build output: `alchemy destroy` deletes it.
import { cpSync, rmSync } from "node:fs";

const here = new URL(".", import.meta.url);
rmSync(new URL("dist", here), { recursive: true, force: true });
cpSync(new URL("site", here), new URL("dist", here), { recursive: true });
