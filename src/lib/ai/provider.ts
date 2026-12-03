import OpenAI from "openai";

/** Railway values are sometimes saved with quotes or a "Bearer " prefix. */
export function readApiKey(): string {
  let key = process.env.OPENAI_API_KEY?.trim() ?? "";
  if (
    (key.startsWith('"') && key.endsWith('"')) ||
    (key.startsWith("'") && key.endsWith("'"))
  ) {
    key = key.slice(1, -1).trim();
  }
  if (key.toLowerCase().startsWith("bearer ")) key = key.slice(7).trim();
  return key;
}

export function isRealAiConfigured(): boolean {
  return readApiKey().length > 0;
}

export function getConfiguredModel(): string {
  return process.env.OPENAI_MODEL?.trim() || "gpt-4o-mini";
}

function providerHost(): string {
  const baseURL = process.env.OPENAI_BASE_URL?.trim();
  if (!baseURL) return "api.openai.com";
  try {
    return new URL(baseURL).host;
  } catch {
    return "custom";
  }
}

/** "real:api.openai.com:gpt-4o-mini" or "mock:none:mock"; stored with every V2 group. */
export function describeModelConfig(): { aiMode: "real" | "mock"; version: string } {
  if (!isRealAiConfigured()) return { aiMode: "mock", version: "mock:none:mock" };
  return { aiMode: "real", version: `real:${providerHost()}:${getConfiguredModel()}` };
}

export interface ResponsesCallResult {
  text: string;
  model: string;
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
}

/** Thrown when OPENAI_API_KEY is missing, so callers can tell misconfiguration from a provider error. */
export class AiNotConfiguredError extends Error {
  constructor() {
    super("No AI provider is configured: OPENAI_API_KEY is not set on the server");
    this.name = "AiNotConfiguredError";
  }
}

/** A call that reached the provider but came back with nothing usable. Retried once more. */
class EmptyResponseError extends Error {
  constructor() {
    super("The AI returned no text");
    this.name = "EmptyResponseError";
  }
}

/** Statuses that mean "try again", not "this request is wrong". */
const TRANSIENT_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

export function isTransientAiError(error: unknown): boolean {
  if (error instanceof EmptyResponseError) return true;
  if (!error || typeof error !== "object") return false;
  if (TRANSIENT_STATUSES.has(Number((error as { status?: unknown }).status ?? 0))) return true;
  const name = String((error as { name?: unknown }).name ?? "");
  if (name === "APIConnectionError" || name === "APIConnectionTimeoutError") return true;
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return /timed? ?out|econnreset|econnrefused|enotfound|epipe|socket hang up|fetch failed|network error/.test(
    message
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One Responses API call with `store: false`. Drops parameters a model rejects
 * (as the original private-support client did) and retries transient provider
 * failures, so a hiccup never turns into fallback text. Other failures throw.
 */
export async function callResponsesApi(options: {
  system: string;
  user: string;
  maxOutputTokens: number;
  timeoutMs?: number;
  /** Provider attempts for transient failures. Lower it where a participant is waiting. */
  maxAttempts?: number;
  /** No further attempt starts once this much time has been spent in total. */
  totalBudgetMs?: number;
}): Promise<ResponsesCallResult> {
  const apiKey = readApiKey();
  if (!apiKey) throw new AiNotConfiguredError();

  // Any OpenAI-compatible provider (OpenRouter, Gemini, Groq) works via OPENAI_BASE_URL.
  const baseURL = process.env.OPENAI_BASE_URL?.trim() || undefined;
  const client = new OpenAI({
    apiKey,
    baseURL,
    ...(options.timeoutMs ? { timeout: options.timeoutMs, maxRetries: 0 } : {}),
  });
  const model = getConfiguredModel();
  const start = Date.now();

  const params: { max_output_tokens?: number; reasoning?: { effort: "none" } } = {
    max_output_tokens: options.maxOutputTokens,
    reasoning: { effort: "none" },
  };

  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  let transientAttempts = 0;
  // Each dropped parameter costs one extra pass that is not a retry of the same request.
  let budget = maxAttempts + 2;

  for (;;) {
    budget -= 1;
    try {
      const created = await client.responses.create({
        model,
        instructions: options.system,
        input: options.user,
        store: false,
        ...params,
      });
      const text = "output_text" in created ? created.output_text.trim() : "";
      if (!text) throw new EmptyResponseError();

      const usage = (created as { usage?: { input_tokens?: number; output_tokens?: number } }).usage;
      return {
        text,
        model,
        latencyMs: Date.now() - start,
        inputTokens: usage?.input_tokens ?? null,
        outputTokens: usage?.output_tokens ?? null,
      };
    } catch (error) {
      const unsupported =
        error instanceof Error ? error.message.match(/Unsupported parameter: '([^']+)'/) : null;
      const name = unsupported?.[1];
      if (budget > 0 && (name === "max_output_tokens" || name === "reasoning")) {
        delete params[name];
        continue;
      }
      const outOfTime =
        options.totalBudgetMs !== undefined && Date.now() - start >= options.totalBudgetMs;
      if (budget > 0 && !outOfTime && transientAttempts < maxAttempts - 1 && isTransientAiError(error)) {
        transientAttempts += 1;
        // Without `reasoning: none` a reasoning model can spend the whole budget
        // thinking and return empty text, so give the retry more room.
        if (error instanceof EmptyResponseError && params.max_output_tokens && !params.reasoning) {
          params.max_output_tokens = Math.min(params.max_output_tokens * 2, 4000);
        }
        await sleep(500 * transientAttempts);
        continue;
      }
      throw error;
    }
  }
}
