/**
 * Value boundary for @earendil-works/pi-ai (REQ-03): the SDK's schema DSL,
 * stream helpers and provider catalog that pi-web calls. Modules that only
 * *call* these never import the SDK for them; the types they need come from
 * ./pi-types. Types cannot live here (ESLint keeps lib/pi/ type-only, but a
 * value boundary must be a plain lib/ module like agent-dir.ts).
 */
// pi-ai stopped re-exporting TypeBox in 1.5.0 (only its extension loader maps
// that import). The SDK still types tool parameters with this exact package and
// version, so the boundary imports it from the same hoisted copy.
export { Type } from "typebox";
export { getSupportedThinkingLevels, normalizeContext } from "@earendil-works/pi-ai";
export { completeSimple } from "@earendil-works/pi-ai/compat";
export { getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
