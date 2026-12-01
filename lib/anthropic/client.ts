import Anthropic from "@anthropic-ai/sdk";
import { getConfig } from "@/lib/config";

let cached: Anthropic | null = null;
export function getAnthropic(): Anthropic {
  if (!cached) {
    const cfg = getConfig();
    // Requests are streamed, so a long high-effort call keeps the socket alive
    // and needs no dispatcher override. `timeout` is per attempt and the SDK
    // retries timeouts, so keep maxRetries low: these calls are expensive.
    cached = new Anthropic({
      apiKey: cfg.anthropic.apiKey,
      timeout: cfg.anthropic.timeoutMs,
      maxRetries: 1
    });
  }
  return cached;
}
