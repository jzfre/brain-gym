import { z } from "zod";

// Every value the Responses API accepts for reasoning.effort. Not every model
// supports all of them (e.g. gpt-6-sol documents none..max without minimal).
export const REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export const MODEL_PROVIDERS = ["openai", "anthropic"] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];
// Effort levels the Anthropic Messages API accepts (output_config.effort).
const ANTHROPIC_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  // Which provider generates and evaluates exercises. Embeddings for semantic
  // deduplication always use OpenAI, and are skipped without OPENAI_API_KEY.
  MODEL_PROVIDER: z.enum(MODEL_PROVIDERS).default("openai"),
  // Required for the provider in use; checked in parseConfig.
  OPENAI_API_KEY: z.string().default(""),
  OPENAI_MODEL: z.string().default(""),
  ANTHROPIC_API_KEY: z.string().default(""),
  ANTHROPIC_MODEL: z.string().min(1).default("claude-opus-5-5"),
  ANTHROPIC_EFFORT: z.enum(ANTHROPIC_EFFORTS).default("xhigh"),
  // Ceiling for thinking plus answer. Requests are streamed, so a large value
  // does not risk an HTTP timeout; 128000 is the model maximum.
  ANTHROPIC_MAX_TOKENS: z.coerce.number().int().min(1024).max(128_000).default(64_000),
  ANTHROPIC_TIMEOUT_MS: z.coerce.number().int().min(1000).default(1_200_000),
  ANTHROPIC_EVAL_TIMEOUT_MS: z.coerce.number().int().min(1000).default(600_000),
  OPENAI_REASONING_EFFORT: z.enum(REASONING_EFFORTS).default("medium"),
  // High reasoning effort + web_search can exceed the SDK's 10-minute default.
  OPENAI_TIMEOUT_MS: z.coerce.number().int().min(1000).default(1_200_000),
  // Evaluations are pure reasoning (no web_search): under a minute at medium
  // effort, several minutes at xhigh. Kept well under the generation ceiling so
  // a stalled socket aborts and retries instead of hanging for the full 20 min;
  // raising it trades away that stall recovery. Clamped to OPENAI_TIMEOUT_MS,
  // which caps every call via the undici dispatcher. See lib/openai/client.ts.
  OPENAI_EVAL_TIMEOUT_MS: z.coerce.number().int().min(1000).default(600_000),
  // The established local seed ID is a GUID with no RFC version/variant bits.
  // Preserve it when validating with Zod 4's stricter UUID implementation.
  LOCAL_USER_ID: z.guid("LOCAL_USER_ID must be a UUID"),
  APP_PASSWORD: z.string().min(1, "APP_PASSWORD is required"),
  // Server-only secret that signs the session cookie. Must NOT equal the login
  // password: the cookie is an HMAC over this value, so it never reveals
  // APP_PASSWORD, and rotating it revokes all sessions. See lib/auth.ts.
  SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be at least 32 characters"),
  EMBEDDING_MODEL: z.string().min(1).default("text-embedding-3-small"),
  DEDUP_SIMILARITY_THRESHOLD: z.coerce.number().min(0).max(1).default(0.85),
  DEDUP_MAX_RETRIES: z.coerce.number().int().min(1).default(3),
  DEDUP_NEIGHBOR_K: z.coerce.number().int().min(1).default(5)
});

export type AppConfig = {
  databaseUrl: string;
  localUserId: string;
  appPassword: string;
  sessionSecret: string;
  openai: {
    apiKey: string;
    model: string;
    reasoningEffort: ReasoningEffort;
    timeoutMs: number;
    evalTimeoutMs: number;
  };
  anthropic: {
    apiKey: string;
    model: string;
    effort: (typeof ANTHROPIC_EFFORTS)[number];
    maxTokens: number;
    timeoutMs: number;
    evalTimeoutMs: number;
  };
  // The provider that generates and evaluates, with its settings. Exercise
  // code reads this instead of a provider-specific section.
  llm: {
    provider: ModelProvider;
    model: string;
    effort: ReasoningEffort;
    evalTimeoutMs: number;
  };
  embedding: {
    model: string;
  };
  dedup: {
    similarityThreshold: number;
    maxRetries: number;
    neighborK: number;
  };
};

export function parseConfig(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>
): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment: ${msg}`);
  }
  const v = parsed.data;
  const missing = (
    v.MODEL_PROVIDER === "anthropic"
      ? [["ANTHROPIC_API_KEY", v.ANTHROPIC_API_KEY]]
      : [
          ["OPENAI_API_KEY", v.OPENAI_API_KEY],
          ["OPENAI_MODEL", v.OPENAI_MODEL]
        ]
  ).filter(([, value]) => !value);
  if (missing.length) {
    throw new Error(
      `Invalid environment: ${missing.map(([name]) => `${name}: ${name} is required`).join("; ")}`
    );
  }
  const openaiEvalTimeoutMs = Math.min(v.OPENAI_EVAL_TIMEOUT_MS, v.OPENAI_TIMEOUT_MS);
  const anthropicEvalTimeoutMs = Math.min(v.ANTHROPIC_EVAL_TIMEOUT_MS, v.ANTHROPIC_TIMEOUT_MS);
  return {
    databaseUrl: v.DATABASE_URL,
    localUserId: v.LOCAL_USER_ID,
    appPassword: v.APP_PASSWORD,
    sessionSecret: v.SESSION_SECRET,
    openai: {
      apiKey: v.OPENAI_API_KEY,
      model: v.OPENAI_MODEL,
      reasoningEffort: v.OPENAI_REASONING_EFFORT,
      timeoutMs: v.OPENAI_TIMEOUT_MS,
      // A larger eval timeout would never take effect: the dispatcher's
      // headers/body timeouts (= OPENAI_TIMEOUT_MS) would cut the call first.
      evalTimeoutMs: openaiEvalTimeoutMs
    },
    anthropic: {
      apiKey: v.ANTHROPIC_API_KEY,
      model: v.ANTHROPIC_MODEL,
      effort: v.ANTHROPIC_EFFORT,
      maxTokens: v.ANTHROPIC_MAX_TOKENS,
      timeoutMs: v.ANTHROPIC_TIMEOUT_MS,
      evalTimeoutMs: anthropicEvalTimeoutMs
    },
    llm:
      v.MODEL_PROVIDER === "anthropic"
        ? {
            provider: "anthropic",
            model: v.ANTHROPIC_MODEL,
            effort: v.ANTHROPIC_EFFORT,
            evalTimeoutMs: anthropicEvalTimeoutMs
          }
        : {
            provider: "openai",
            model: v.OPENAI_MODEL,
            effort: v.OPENAI_REASONING_EFFORT,
            evalTimeoutMs: openaiEvalTimeoutMs
          },
    embedding: { model: v.EMBEDDING_MODEL },
    dedup: {
      similarityThreshold: v.DEDUP_SIMILARITY_THRESHOLD,
      maxRetries: v.DEDUP_MAX_RETRIES,
      neighborK: v.DEDUP_NEIGHBOR_K
    }
  };
}

let cached: AppConfig | null = null;
export function getConfig(): AppConfig {
  if (!cached) cached = parseConfig(process.env);
  return cached;
}
