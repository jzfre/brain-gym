import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { callAnthropicStructured } from "@/lib/anthropic/structured";
import {
  MemoGeneratedProblemSchema,
  MemoEvaluationSchema
} from "@/lib/exercises/memo-extraction/schemas";
import {
  IncidentGeneratedProblemSchema,
  IncidentEvaluationSchema
} from "@/lib/exercises/incident-response/schemas";
import {
  LsatGeneratedProblemSchema,
  LsatEvaluationSchema
} from "@/lib/exercises/lsat-logical-reasoning/schemas";

const Schema = z.object({ title: z.string(), score: z.number() });
type Body = Record<string, any>;

function fakeClient(...messages: Array<Record<string, unknown>>) {
  const bodies: Body[] = [];
  const options: unknown[] = [];
  const stream = vi.fn((body: Body, requestOptions?: unknown) => {
    // The request's message list is extended in place between paused turns.
    bodies.push(structuredClone({ ...body, output_config: { effort: body.output_config.effort } }));
    options.push(requestOptions);
    return { finalMessage: async () => messages[bodies.length - 1] };
  });
  return { client: { beta: { messages: { stream } } } as never, stream, bodies, options };
}
const done = (parsed: unknown) => ({
  stop_reason: "end_turn",
  content: [{ type: "text", text: JSON.stringify(parsed) }],
  parsed_output: parsed,
  usage: { input_tokens: 10, output_tokens: 5 }
});
const request = {
  model: "claude-opus-5-5",
  maxTokens: 64_000,
  effort: "xhigh" as const,
  input: [
    { role: "system" as const, content: "Base rules" },
    { role: "developer" as const, content: "Generator rules" },
    { role: "user" as const, content: "Make a problem" }
  ]
};

describe("Anthropic structured call", () => {
  it("sends system prompts, effort, adaptive thinking and the fallback opt-in", async () => {
    const fake = fakeClient(done({ title: "hi", score: 7 }));
    const controller = new AbortController();
    const result = await callAnthropicStructured(request, Schema, {
      client: fake.client,
      timeoutMs: 5000,
      signal: controller.signal
    });
    expect(result).toMatchObject({ status: "completed", output_parsed: { title: "hi", score: 7 } });
    expect(fake.bodies[0]).toMatchObject({
      model: "claude-opus-5-5",
      max_tokens: 64_000,
      system: [
        { type: "text", text: "Base rules" },
        { type: "text", text: "Generator rules" }
      ],
      messages: [{ role: "user", content: "Make a problem" }],
      thinking: { type: "adaptive" },
      output_config: { effort: "xhigh" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default"
    });
    expect(fake.bodies[0]).not.toHaveProperty("tools");
    expect(fake.stream.mock.calls[0][0].output_config.format.type).toBe("json_schema");
    expect(fake.options[0]).toEqual({ timeout: 5000, signal: controller.signal });
  });

  it("maps web search to the server tool and resumes a paused turn", async () => {
    const paused = {
      stop_reason: "pause_turn",
      content: [{ type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} }],
      parsed_output: null,
      usage: { input_tokens: 100, output_tokens: 20 }
    };
    const fake = fakeClient(paused, done({ title: "found", score: 3 }));
    const result = await callAnthropicStructured(
      { ...request, tools: [{ type: "web_search" }] },
      Schema,
      { client: fake.client }
    );
    expect(fake.bodies[0].tools).toEqual([{ type: "web_search_20260209", name: "web_search" }]);
    expect(fake.bodies[0].messages).toHaveLength(1);
    // The paused assistant turn goes back unchanged, with no extra user message.
    expect(fake.bodies[1].messages).toEqual([
      { role: "user", content: "Make a problem" },
      { role: "assistant", content: paused.content }
    ]);
    expect(result.output_parsed).toEqual({ title: "found", score: 3 });
    expect(result.usage).toMatchObject({
      output_tokens: 5,
      paused_turns: [{ input_tokens: 100, output_tokens: 20 }]
    });
  });

  it("reports a refusal or a truncated answer as not completed", async () => {
    const refused = fakeClient({
      stop_reason: "refusal",
      stop_details: { type: "refusal", category: "cyber", explanation: null },
      content: [],
      parsed_output: null,
      usage: {}
    });
    expect(
      await callAnthropicStructured(request, Schema, { client: refused.client })
    ).toMatchObject({ status: "refusal: cyber", output_parsed: null });
    const cut = fakeClient({ ...done({ title: "partial", score: 1 }), stop_reason: "max_tokens" });
    expect(await callAnthropicStructured(request, Schema, { client: cut.client })).toMatchObject({
      status: "max_tokens",
      output_parsed: null
    });
  });

  // Limits from the structured outputs documentation; exceeding them is a 400.
  it.each([
    ["MemoGeneration", MemoGeneratedProblemSchema],
    ["MemoEvaluation", MemoEvaluationSchema],
    ["IncidentGeneration", IncidentGeneratedProblemSchema],
    ["IncidentEvaluation", IncidentEvaluationSchema],
    ["LsatGeneration", LsatGeneratedProblemSchema],
    ["LsatEvaluation", LsatEvaluationSchema]
  ] as const)("converts %s within the provider's schema limits", (_name, schema) => {
    const format = betaZodOutputFormat(schema) as unknown as { schema: unknown };
    let unions = 0;
    let optional = 0;
    (function walk(node: unknown): void {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) return node.forEach(walk);
      const value = node as Record<string, any>;
      if (value.type === "object") {
        expect(value.additionalProperties).toBe(false);
        for (const [key, property] of Object.entries<any>(value.properties ?? {})) {
          if (property.anyOf || Array.isArray(property.type)) unions++;
          if (!(value.required ?? []).includes(key)) optional++;
        }
      }
      for (const key of ["minimum", "maximum", "multipleOf", "minLength", "maxLength"])
        expect(value).not.toHaveProperty(key);
      Object.values(value).forEach(walk);
    })(format.schema);
    expect(unions).toBeLessThanOrEqual(16);
    expect(optional).toBeLessThanOrEqual(24);
  });
});
