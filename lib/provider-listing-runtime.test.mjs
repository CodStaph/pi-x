import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

const { collectProviderListingInputs } = await createJiti(import.meta.url)
  .import("./provider-listing-runtime.ts");
const { storeProviderCredential, removeStoredCredentialIfType } = await createJiti(import.meta.url)
  .import("./provider-credential-store.ts");

/**
 * The runtime exactly as lib/model-runtime.ts builds it for the auth routes:
 * extensions loaded, no create-time refresh. A stored credential must still
 * report as configured — without an availability pass getProviderAuthStatus()
 * reads an empty snapshot and a just-saved API key looks unsaved.
 */
async function withRuntime(providerId, run) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-listing-"));
  const authPath = join(dir, "auth.json");
  await writeFile(authPath, "{}", { mode: 0o600 });
  try {
    const runtime = await ModelRuntime.create({
      authPath,
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    await run({ runtime, authPath });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a stored API key reports as configured through the provider listing", async () => {
  await withRuntime("anthropic", async ({ runtime, authPath }) => {
    await storeProviderCredential("anthropic", { type: "api_key", key: "test-secret" }, authPath);

    const inputs = await collectProviderListingInputs(runtime);
    const listed = inputs.find((entry) => entry.id === "anthropic");
    assert.ok(listed, "anthropic is a built-in provider and must be listed");
    assert.equal(listed.status.configured, true);
    assert.equal(listed.credentialType, "api_key");
  });
});

test("removing the stored key reports the provider as not configured again", async () => {
  await withRuntime("anthropic", async ({ runtime, authPath }) => {
    await storeProviderCredential("anthropic", { type: "api_key", key: "test-secret" }, authPath);
    assert.equal(
      (await collectProviderListingInputs(runtime))
        .find((p) => p.id === "anthropic").status.configured,
      true,
    );

    assert.deepEqual(
      await removeStoredCredentialIfType("anthropic", "api_key", authPath),
      { status: "removed" },
    );
    assert.equal(
      (await collectProviderListingInputs(runtime))
        .find((p) => p.id === "anthropic").status.configured,
      false,
    );
  });
});
