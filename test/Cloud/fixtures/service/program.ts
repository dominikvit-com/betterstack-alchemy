/** A plain Node program (no handler export): an async Service runs it as is. */
import { writeFileSync } from "node:fs";

writeFileSync(process.env.MARKER_FILE ?? "/tmp/alchemy-program-marker", "program ran");
setInterval(() => undefined, 1 << 30);
