import type Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { ZodType } from "zod";
import { getAnthropic } from "./client";

export const ANTHROPIC_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type AnthropicEffort = (typeof ANTHROPIC_EFFORTS)[number];

// The stored form of one request. It is plain JSON so a recovered job can send
// exactly the request its first attempt prepared.
export type AnthropicStructuredRequest = {
  model: string;
  input: string | Array<{ role: "system" | "user" | "developer"; content: string }>;
  tools?: Array<{ type: "web_search" }>;
  effort?: AnthropicEffort;
  maxTokens: number;
};

export type AnthropicStructuredResponse = {
  output_parsed: unknown;
  usage: unknown;
  /** "completed", or the stop reason that ended the response early. */
  status: string;
  [key: string]: unknown;
};

type Client = { beta: { messages: Pick<Anthropic["beta"]["messages"], "stream"> } };

// A long web-search turn can be paused by the API and must be sent back to
// continue. Each resume is another billed request, so the count is bounded.
const MAX_PAUSED_TURNS = 8;

export async function callAnthropicStructured(
  request: AnthropicStructuredRequest,
  schema: ZodType,
  options: { client?: Client; timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<AnthropicStructuredResponse> {
  const client = options.client ?? getAnthropic();
  const input =
    typeof request.input === "string"
      ? [{ role: "user" as const, content: request.input }]
      : request.input;
  const system = input
    .filter((message) => message.role !== "user")
    .map((message) => ({ type: "text" as const, text: message.content }));
  const messages: Anthropic.Beta.BetaMessageParam[] = input
    .filter((message) => message.role === "user")
    .map((message) => ({ role: "user", content: message.content }));
  const requestOptions = {
    ...(options.timeoutMs ? { timeout: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {})
  };
  const earlierUsage: unknown[] = [];
  for (let turn = 0; ; turn++) {
    // Streaming keeps the connection alive through long thinking and searches;
    // only the final message is used.
    const message = await client.beta.messages
      .stream(
        {
          model: request.model,
          max_tokens: request.maxTokens,
          ...(system.length ? { system } : {}),
          messages,
          // Thinking is always on for current Opus models; adaptive is also the
          // only accepted mode. Depth is set by effort.
          thinking: { type: "adaptive" },
          output_config: {
            ...(request.effort ? { effort: request.effort } : {}),
            format: betaZodOutputFormat(schema)
          },
          ...(request.tools?.length
            ? { tools: [{ type: "web_search_20260209" as const, name: "web_search" as const }] }
            : {}),
          // If a safety classifier declines the request, the API reruns it on
          // the fallback model Anthropic recommends instead of returning the refusal.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default"
        },
        requestOptions
      )
      .finalMessage();
    if (message.stop_reason === "pause_turn" && turn < MAX_PAUSED_TURNS) {
      earlierUsage.push(message.usage);
      messages.push({
        role: "assistant",
        content: message.content as Anthropic.Beta.BetaContentBlockParam[]
      });
      continue;
    }
    const status =
      message.stop_reason === "end_turn"
        ? "completed"
        : message.stop_reason === "refusal"
          ? `refusal${message.stop_details?.category ? `: ${message.stop_details.category}` : ""}`
          : String(message.stop_reason);
    return {
      ...message,
      output_parsed: status === "completed" ? message.parsed_output : null,
      usage: earlierUsage.length ? { ...message.usage, paused_turns: earlierUsage } : message.usage,
      status
    };
  }
}
