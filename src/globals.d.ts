// Alchemy's build-time globals (`globalThis.__ALCHEMY_RUNTIME__`, …) live in
// core's Phase.ts; a package's own `declare global` would hide them under
// TypeScript 7, so import them instead.
import type {} from "alchemy/Phase";
