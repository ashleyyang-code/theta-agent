import { config } from "./config";
import type { ChatMessage } from "./prompts";

export class ModelError extends Error {
  kind: string;

  constructor(kind: string, message: string) {
    super(message);
    this.name = "ModelError";
    this.kind = kind;
  }
}

class Semaphore {
  private available: number;
  private waiters: Array<() => void> = [];

  constructor(limit: number) {
    this.available = Math.max(1, limit);
  }

  tryAcquire(): boolean {
    if (this.available > 0) {
      this.available -= 1;
      return true;
    }
    return false;
  }

  acquire(): Promise<void> {
    if (this.available > 0) {
      this.available -= 1;
      return Promise.resolve();
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiters.push(() => {
      this.available -= 1;
      resolve();
    });
    return promise;
  }

  release(): void {
    this.available += 1;
    const next = this.waiters.shift();
    if (next) next();
  }
}

export const modelSlots = new Semaphore(config.maxConcurrent);

export interface CompletionResult {
  content: string;
  finishReason: string | null;
  usage: { prompt_tokens?: number; completion_tokens?: number } | null;
}

interface CompletionOptions {
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  timeoutMs?: number;
}

function payload(messages: ChatMessage[], options: CompletionOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: config.modelId,
    messages,
    max_tokens: options.maxTokens ?? 512,
    temperature: options.temperature ?? 0.7,
    top_p: options.topP ?? 0.9,
    stream: false,
  };
  if (config.reasoningEffort) body.reasoning_effort = config.reasoningEffort;
  return body;
}

async function requestOnce(
  messages: ChatMessage[],
  options: CompletionOptions,
): Promise<CompletionResult> {
  const response = await fetch(`${config.modelBaseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.modelApiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload(messages, options)),
    signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
  });

  if (!response.ok) {
    const kind = response.status >= 500 ? "upstream_5xx" : "upstream_4xx";
    throw new ModelError(kind, `upstream_${response.status}`);
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new ModelError("bad_response", "upstream_json");
  }

  const body = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  const choices = body?.choices;
  const first = Array.isArray(choices) ? choices[0] : null;
  const firstRecord = first && typeof first === "object" ? (first as Record<string, unknown>) : null;
  const message =
    firstRecord?.message && typeof firstRecord.message === "object"
      ? (firstRecord.message as Record<string, unknown>)
      : null;
  const raw = message?.content;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new ModelError("empty", "empty_reply");
  }

  const content = raw
    .trim()
    .replace(/^[\s—–-]+/, "")
    .replace(/^["“']/, "")
    .trim();

  if (!content) throw new ModelError("empty", "empty_reply");

  const usage = body?.usage && typeof body.usage === "object" ? (body.usage as Record<string, unknown>) : null;
  return {
    content,
    finishReason: typeof firstRecord?.finish_reason === "string" ? firstRecord.finish_reason : null,
    usage: usage
      ? {
          prompt_tokens: typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : undefined,
          completion_tokens: typeof usage.completion_tokens === "number" ? usage.completion_tokens : undefined,
        }
      : null,
  };
}

export async function modelChat(
  messages: ChatMessage[],
  options: CompletionOptions = {},
): Promise<CompletionResult> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await requestOnce(messages, options);
    } catch (error) {
      if (error instanceof ModelError) throw error;
      if (error instanceof TypeError && attempt === 0) continue;
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new ModelError("timeout", "model_timeout");
      }
      throw new ModelError("network", "model_network");
    }
  }
  throw new ModelError("network", "model_network");
}

let healthCache: { at: number; up: boolean } | null = null;

export async function modelIsUp(): Promise<boolean> {
  const now = Date.now();
  if (healthCache && now - healthCache.at < 10_000) return healthCache.up;

  let up = false;
  try {
    const response = await fetch(`${config.modelBaseUrl}/models`, {
      headers: { authorization: `Bearer ${config.modelApiKey}` },
      signal: AbortSignal.timeout(2_000),
    });
    up = response.ok;
  } catch {
    up = false;
  }
  healthCache = { at: now, up };
  return up;
}

export function trimToLastSentence(text: string): string {
  const matches = [...text.matchAll(/[^.!?]+[.!?]+/g)];
  if (matches.length === 0) return text.trim();
  const last = matches[matches.length - 1][0];
  return last.trim();
}
