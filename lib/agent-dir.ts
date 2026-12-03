/**
 * The agent directory (`~/.pi/agent`) and its directory name, from the SDK.
 *
 * Dozens of modules need the agent dir — settings, MCP, migrations, the
 * scheduled-task store, the skill services. Importing the SDK for it in every
 * one of them would put the boundary ratchet (`scripts/measure-sdk-boundary.mjs`)
 * at twenty-plus direct imports for a single function; here it is one, in the
 * facade. The SDK owns the resolution (it honours the same env overrides the
 * CLI does), so this module re-exports rather than reimplements.
 */
export { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
