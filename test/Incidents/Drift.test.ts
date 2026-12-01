/**
 * Every Incidents resource in the catalog: out-of-band deletes and edits are left
 * alone by an unchanged deploy and repaired by drift repair (see `test/support/table.ts`).
 */
import { driftSuite } from "../support/table.ts";

driftSuite("Incidents");
