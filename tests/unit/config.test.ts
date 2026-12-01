import { describe, it, expect } from "vitest";
import { parseConfig } from "@/lib/config";

describe("parseConfig", () => {
  it("returns config when required env vars are set", () => {
    const cfg = parseConfig({
      DATABASE_URL: "postgresql://x",
      OPENAI_API_KEY: "sk-test",
      OPENAI_MODEL: "gpt-5.5",
      OPENAI_REASONING_EFFORT: "medium",
      LOCAL_USER_ID: "00000000-0000-0000-0000-000000000001",
      APP_PASSWORD: "test-password",
      SESSION_SECRET: "0123456789abcdef0123456789abcdef"
    });
    expect(cfg.openai.model).toBe("gpt-5.5");
    expect(cfg.localUserId).toBe("00000000-0000-0000-0000-000000000001");
  });

  it("throws when OPENAI_API_KEY is missing", () => {
    expect(() =>
      parseConfig({
        DATABASE_URL: "postgresql://x",
        OPENAI_MODEL: "gpt-5.5",
        OPENAI_REASONING_EFFORT: "medium",
        LOCAL_USER_ID: "00000000-0000-0000-0000-000000000001",
      APP_PASSWORD: "test-password",
      SESSION_SECRET: "0123456789abcdef0123456789abcdef"
      } as Record<string, string>)
    ).toThrow(/OPENAI_API_KEY/);
  });

  it("defaults reasoning effort to medium when unset", () => {
    const cfg = parseConfig({
      DATABASE_URL: "postgresql://x",
      OPENAI_API_KEY: "sk-test",
      OPENAI_MODEL: "gpt-5.5",
      LOCAL_USER_ID: "00000000-0000-0000-0000-000000000001",
      APP_PASSWORD: "test-password",
      SESSION_SECRET: "0123456789abcdef0123456789abcdef"
    });
    expect(cfg.openai.reasoningEffort).toBe("medium");
  });

  it("accepts xhigh reasoning effort", () => {
    const cfg = parseConfig({ ...baseEnv, OPENAI_REASONING_EFFORT: "xhigh" });
    expect(cfg.openai.reasoningEffort).toBe("xhigh");
  });

  it("rejects an unknown reasoning effort", () => {
    expect(() => parseConfig({ ...baseEnv, OPENAI_REASONING_EFFORT: "ultra" })).toThrow(
      /OPENAI_REASONING_EFFORT/
    );
  });
});

const VALID_SECRET = "0123456789abcdef0123456789abcdef"; // 32 chars

const baseEnv = {
  DATABASE_URL: "postgresql://brain:brain@localhost:5438/brain_gym?schema=public",
  OPENAI_API_KEY: "sk-test",
  OPENAI_MODEL: "gpt-5.5",
  LOCAL_USER_ID: "00000000-0000-0000-0000-000000000001",
  APP_PASSWORD: "pw",
  SESSION_SECRET: VALID_SECRET
};

describe("config: session secret", () => {
  it("exposes a valid SESSION_SECRET", () => {
    expect(parseConfig(baseEnv).sessionSecret).toBe(VALID_SECRET);
  });

  it("throws when SESSION_SECRET is missing", () => {
    const { SESSION_SECRET: _omit, ...withoutSecret } = baseEnv;
    expect(() => parseConfig(withoutSecret)).toThrow(/SESSION_SECRET/);
  });

  it("throws when SESSION_SECRET is too short", () => {
    expect(() => parseConfig({ ...baseEnv, SESSION_SECRET: "too-short" })).toThrow(/SESSION_SECRET/);
  });
});

describe("config: openai timeout", () => {
  it("defaults to 20 minutes", () => {
    expect(parseConfig(baseEnv).openai.timeoutMs).toBe(1_200_000);
  });

  it("reads an override and coerces it", () => {
    expect(parseConfig({ ...baseEnv, OPENAI_TIMEOUT_MS: "300000" }).openai.timeoutMs).toBe(300_000);
  });

  it("rejects sub-second and non-integer values", () => {
    expect(() => parseConfig({ ...baseEnv, OPENAI_TIMEOUT_MS: "999" })).toThrow();
    expect(() => parseConfig({ ...baseEnv, OPENAI_TIMEOUT_MS: "1.5e4.2" })).toThrow();
  });
});

describe("config: openai eval timeout", () => {
  it("defaults to 10 minutes", () => {
    expect(parseConfig(baseEnv).openai.evalTimeoutMs).toBe(600_000);
  });

  it("reads an override and coerces it", () => {
    expect(parseConfig({ ...baseEnv, OPENAI_EVAL_TIMEOUT_MS: "120000" }).openai.evalTimeoutMs).toBe(
      120_000
    );
  });

  it("is capped by OPENAI_TIMEOUT_MS, which bounds every call via the dispatcher", () => {
    expect(parseConfig({ ...baseEnv, OPENAI_TIMEOUT_MS: "300000" }).openai.evalTimeoutMs).toBe(300_000);
    expect(
      parseConfig({ ...baseEnv, OPENAI_TIMEOUT_MS: "300000", OPENAI_EVAL_TIMEOUT_MS: "120000" }).openai
        .evalTimeoutMs
    ).toBe(120_000);
  });

  it("rejects sub-second and non-integer values", () => {
    expect(() => parseConfig({ ...baseEnv, OPENAI_EVAL_TIMEOUT_MS: "999" })).toThrow();
    expect(() => parseConfig({ ...baseEnv, OPENAI_EVAL_TIMEOUT_MS: "1.5e4.2" })).toThrow();
  });
});

describe("config: embedding & dedup", () => {
  it("applies defaults when not set", () => {
    const cfg = parseConfig(baseEnv);
    expect(cfg.embedding.model).toBe("text-embedding-3-small");
    expect(cfg.dedup.similarityThreshold).toBe(0.85);
    expect(cfg.dedup.maxRetries).toBe(3);
    expect(cfg.dedup.neighborK).toBe(5);
  });

  it("reads overrides and coerces numbers", () => {
    const cfg = parseConfig({
      ...baseEnv,
      EMBEDDING_MODEL: "text-embedding-3-large",
      DEDUP_SIMILARITY_THRESHOLD: "0.9",
      DEDUP_MAX_RETRIES: "5",
      DEDUP_NEIGHBOR_K: "8"
    });
    expect(cfg.embedding.model).toBe("text-embedding-3-large");
    expect(cfg.dedup.similarityThreshold).toBe(0.9);
    expect(cfg.dedup.maxRetries).toBe(5);
    expect(cfg.dedup.neighborK).toBe(8);
  });

  it("rejects out-of-bounds and non-integer dedup values", () => {
    expect(() => parseConfig({ ...baseEnv, DEDUP_SIMILARITY_THRESHOLD: "1.5" })).toThrow();
    expect(() => parseConfig({ ...baseEnv, DEDUP_SIMILARITY_THRESHOLD: "-0.1" })).toThrow();
    expect(() => parseConfig({ ...baseEnv, DEDUP_MAX_RETRIES: "0" })).toThrow();
    expect(() => parseConfig({ ...baseEnv, DEDUP_MAX_RETRIES: "2.5" })).toThrow();
    expect(() => parseConfig({ ...baseEnv, DEDUP_NEIGHBOR_K: "0" })).toThrow();
  });
});

describe("model provider selection", () => {
  const anthropicEnv = (() => {
    const { OPENAI_API_KEY: _key, OPENAI_MODEL: _model, ...rest } = baseEnv as Record<string, string>;
    return { ...rest, MODEL_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant-test" };
  })();

  it("uses OpenAI by default", () => {
    expect(parseConfig(baseEnv).llm).toMatchObject({ provider: "openai", model: baseEnv.OPENAI_MODEL });
  });

  it("defaults Anthropic to Opus 5.5 at xhigh effort and needs no OpenAI settings", () => {
    const cfg = parseConfig(anthropicEnv);
    expect(cfg.llm).toEqual({
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "xhigh",
      evalTimeoutMs: 600_000
    });
    expect(cfg.anthropic).toMatchObject({ maxTokens: 64_000, timeoutMs: 1_200_000 });
    expect(cfg.openai.apiKey).toBe("");
  });

  it("requires the key of the selected provider and rejects unknown values", () => {
    expect(() => parseConfig({ ...anthropicEnv, ANTHROPIC_API_KEY: "" })).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => parseConfig({ ...baseEnv, MODEL_PROVIDER: "other" })).toThrow(/MODEL_PROVIDER/);
    expect(() => parseConfig({ ...anthropicEnv, ANTHROPIC_EFFORT: "minimal" })).toThrow(/ANTHROPIC_EFFORT/);
    expect(() => parseConfig({ ...anthropicEnv, ANTHROPIC_MAX_TOKENS: "500000" })).toThrow(/ANTHROPIC_MAX_TOKENS/);
  });
});
