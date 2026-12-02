// The upstream APIs the gateway reaches. Each one names the secret it injects (a Worker secret of the same name,
// synced from the vault) and how that provider expects its key. Agents point their SDK's base URL at
// https://<gateway>/<provider> and put their grant token where the SDK puts the API key; the gateway swaps it for
// the real key, so the key itself never enters the agent's environment.

export type Inject =
  | { type: "bearer" }                       // Authorization: Bearer <key>
  | { type: "prefix"; prefix: string }        // Authorization: <prefix> <key>   (fal: "Key")
  | { type: "header"; name: string }          // <name>: <key>
  | { type: "query"; name: string };          // ?<name>=<key>

export interface Provider {
  base: string;
  key: string;
  inject: Inject[];
}

export const PROVIDERS: Record<string, Provider> = {
  openai: { base: "https://api.openai.com", key: "OPENAI_API_KEY", inject: [{ type: "bearer" }] },
  xai: { base: "https://api.x.ai", key: "XAI_API_KEY", inject: [{ type: "bearer" }] },
  deepseek: { base: "https://api.deepseek.com", key: "DEEPSEEK_API_KEY", inject: [{ type: "bearer" }] },
  openrouter: { base: "https://openrouter.ai/api", key: "OPENROUTER_API_KEY", inject: [{ type: "bearer" }] },
  // Our ARK key is BytePlus ModelArk (international), not Volcano Engine China (ark.cn-beijing.volces.com), whose
  // API answers "The API key doesn't exist" for it. Same /api/v3 paths.
  ark: { base: "https://ark.ap-southeast.bytepluses.com", key: "ARK_API_KEY", inject: [{ type: "bearer" }] },
  gemini: { base: "https://generativelanguage.googleapis.com", key: "GEMINI_API_KEY", inject: [{ type: "header", name: "x-goog-api-key" }] },
  elevenlabs: { base: "https://api.elevenlabs.io", key: "ELEVENLABS_API_KEY", inject: [{ type: "header", name: "xi-api-key" }] },
  fish: { base: "https://api.fish.audio", key: "FISH_AUDIO_KEY", inject: [{ type: "bearer" }] },
  fal: { base: "https://fal.run", key: "FAL_KEY", inject: [{ type: "prefix", prefix: "Key" }] },
  "fal-queue": { base: "https://queue.fal.run", key: "FAL_KEY", inject: [{ type: "prefix", prefix: "Key" }] },
  "fal-rest": { base: "https://rest.alpha.fal.ai", key: "FAL_KEY", inject: [{ type: "prefix", prefix: "Key" }] },
  runpod: { base: "https://api.runpod.ai", key: "RUNPOD_KEY", inject: [{ type: "bearer" }] },
  // RunPod's REST API is api.runpod.io/v2 (v1 at rest.runpod.io is gone); its GraphQL API reads the key from ?api_key=.
  "runpod-rest": { base: "https://api.runpod.io", key: "RUNPOD_KEY", inject: [{ type: "bearer" }] },
  "runpod-graphql": { base: "https://api.runpod.io", key: "RUNPOD_KEY", inject: [{ type: "bearer" }, { type: "query", name: "api_key" }] },
  browseruse: {
    base: "https://api.browser-use.com",
    key: "BROWSERUSE_API_KEY",
    inject: [{ type: "bearer" }, { type: "header", name: "x-browser-use-api-key" }]
  }
};

// Every place an SDK may put its API key. The gateway looks for the grant token in all of them and strips all of
// them before it forwards, so nothing the agent sent as a credential reaches the provider.
export const CREDENTIAL_HEADERS = ["authorization", "x-api-key", "x-goog-api-key", "xi-api-key", "x-browser-use-api-key", "api-key"];
export const CREDENTIAL_QUERY = ["key", "api_key"];
