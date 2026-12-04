import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

const cwd = fileURLToPath(new URL("../", import.meta.url));
// `test/` holds merge guards: assertions about the repository (source markers,
// manifest/sentinel agreement), not about runtime behaviour.
const roots = ["app", "lib", "scripts", "components", "hooks", "public", "pi-workspace-manager", "test"];
function collect(directory) {
  return readdirSync(path.join(cwd, directory), { withFileTypes: true }).flatMap((entry) => {
    const relative = path.join(directory, entry.name);
    if (entry.isDirectory()) return collect(relative);
    return entry.isFile() && entry.name.endsWith(".test.mjs") ? [relative] : [];
  });
}
const files = roots.flatMap(collect).sort();
if (process.argv.includes("--list")) {
  console.log(JSON.stringify(files.map((file) => file.split(path.sep).join("/"))));
  process.exit(0);
}
if (files.length === 0) throw new Error("No test files found");
console.log(`Running ${files.length} test files`);
// Test files run concurrently, one process each. Unlimited concurrency
// oversubscribes the machine (hundreds of node + git processes at once) and
// wall-clock-sensitive tests then flake: retrieval's deadline-bound ranking
// degrades legitimately, and MCP host/sign-in timers race the event loop.
// Bound it to the machine's parallelism so a core never runs two suites at
// once; PI_TEST_CONCURRENCY overrides for reproducing a flake on purpose.
const concurrency = process.env.PI_TEST_CONCURRENCY
  ? Number(process.env.PI_TEST_CONCURRENCY)
  : availableParallelism();
const result = spawnSync(process.execPath, [
  "--experimental-strip-types", "--test", "--test-force-exit", "--test-concurrency", String(concurrency), ...process.argv.slice(2), ...files,
], { cwd, stdio: "inherit", shell: false });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
