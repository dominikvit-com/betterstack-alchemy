// Adapted from @alchemy.run/axiom@2.0.0-beta.87 (Apache-2.0), src/Contributions.ts; modified.
import * as Contributions from "alchemy/Contributions";

/**
 * What the alchemy CLI, the Alchemist API and the test harness load from this
 * package without the user's stack (declared under `alchemy.contributes` in
 * package.json). Imported on every CLI start, so it holds lazy fields only.
 */
export default Contributions.make({
  name: "betterstack",
  auth: Contributions.lazy(
    () => import("./AuthProvider.ts"),
    (module) => module.BetterStackAuth,
  ),
});
