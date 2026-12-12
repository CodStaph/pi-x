import type { ModelRuntime } from "./pi-types";
import type { ProviderCredentialType, ProviderListingInput } from "@/lib/provider-listing";

/**
 * Adapter between `ModelRuntime` and the pure listing helpers in
 * `lib/provider-listing.ts`.
 */
export async function collectProviderListingInputs(
  modelRuntime: ModelRuntime,
): Promise<ProviderListingInput[]> {
  // Since SDK 1.6.1 getProviderAuthStatus() reports a stored credential as
  // configured only once the availability snapshot has resolved it.
  // createModelRuntimeWithExtensions() builds the runtime with
  // refreshOnCreate: false, so nothing else runs that pass: without this,
  // every stored key reads as not configured and a just-saved API key looks
  // unsaved when Settings reopens. The pass is offline (checkAuth resolves
  // credentials locally), so it cannot reach the network.
  await modelRuntime.getAvailable();

  const models = modelRuntime.getModels();

  const credentialTypes = new Map<string, ProviderCredentialType>();
  try {
    for (const credential of await modelRuntime.listCredentials()) {
      if (credential.type === "api_key" || credential.type === "oauth") {
        credentialTypes.set(credential.providerId, credential.type);
      }
    }
  } catch {
    // A damaged auth.json must not empty the provider list; fall back to the
    // per-provider auth status only.
  }

  return modelRuntime.getProviders().map((provider) => ({
    id: provider.id,
    name: provider.name,
    hasApiKeyLogin: Boolean(provider.auth.apiKey?.login),
    hasOAuth: Boolean(provider.auth.oauth),
    ...(provider.auth.oauth?.name ? { oauthName: provider.auth.oauth.name } : {}),
    status: modelRuntime.getProviderAuthStatus(provider.id),
    ...(credentialTypes.has(provider.id)
      ? { credentialType: credentialTypes.get(provider.id) }
      : {}),
    modelCount: models.filter((model) => model.provider === provider.id).length,
  }));
}
