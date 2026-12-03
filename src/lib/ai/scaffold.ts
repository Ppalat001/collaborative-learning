import { AiNotConfiguredError, callResponsesApi, readApiKey } from "@/lib/ai/provider";
import {
  buildScaffoldRequest,
  getMockScaffoldResponse,
} from "@/lib/prompts";
import type { ScaffoldingType, Scenario } from "@/lib/types";

export function describeAiError(error: unknown): string {
  if (error instanceof AiNotConfiguredError) {
    return "No AI service is configured: OPENAI_API_KEY is missing on the server. Set it in Railway under Service -> Variables and redeploy.";
  }
  const status =
    typeof error === "object" && error !== null && "status" in error
      ? Number((error as { status: unknown }).status)
      : 0;
  const raw = error instanceof Error ? error.message : "Unknown error";
  const message = raw.replace(/sk-[A-Za-z0-9_-]+/g, "sk-…").slice(0, 300);

  if (status === 401) {
    return "OpenAI rejected the API key. In Railway, OPENAI_API_KEY must be only the key (sk-...), with no quotes, and the service must be redeployed.";
  }
  if (status === 429) {
    return "OpenAI refused the request: the account has no remaining credit or is rate-limited. Add billing credit in the OpenAI dashboard, then try again.";
  }
  if (status === 404) {
    return `OpenAI could not find the model. Check OPENAI_MODEL. ${message}`;
  }
  return `The AI could not respond${status ? ` (${status})` : ""}: ${message}`;
}

export interface ScaffoldResult {
  response: string;
  model: string;
  latencyMs: number;
  systemPrompt: string;
  userPrompt: string;
  mocked: boolean;
  /** Why demo text was shown instead of a model answer; null when the AI answered. */
  fallbackReason: string | null;
}

/** Writes the demo text used when no API key is set; only the synthetic pilot fixture sets one. */
export type MockScaffoldWriter = (
  scaffoldingType: ScaffoldingType,
  scenario: Scenario,
  discussionText: string,
  groupAnswer: string
) => string;

const globalForMock = globalThis as typeof globalThis & { __collabMockScaffoldWriter?: MockScaffoldWriter };

export function setMockScaffoldWriter(writer: MockScaffoldWriter | null) {
  globalForMock.__collabMockScaffoldWriter = writer ?? undefined;
}

export async function generateScaffoldResponse(
  scaffoldingType: ScaffoldingType,
  scenario: Scenario,
  discussionText: string,
  groupAnswer = ""
): Promise<ScaffoldResult> {
  const { system, user } = buildScaffoldRequest(scaffoldingType, {
    scenario,
    discussionText,
    groupAnswer,
  });

  if (scaffoldingType === "no_assistance") {
    return {
      response: getMockScaffoldResponse(scaffoldingType, scenario),
      model: "none",
      latencyMs: 0,
      systemPrompt: system,
      userPrompt: user,
      mocked: true,
      fallbackReason: null,
    };
  }

  const fallback = (reason: string): ScaffoldResult => {
    const writer = globalForMock.__collabMockScaffoldWriter;
    return {
      response: writer
        ? writer(scaffoldingType, scenario, discussionText, groupAnswer)
        : getMockScaffoldResponse(scaffoldingType, scenario),
      model: "mock",
      latencyMs: 0,
      systemPrompt: system,
      userPrompt: user,
      mocked: true,
      fallbackReason: reason,
    };
  };

  if (!readApiKey()) {
    console.error("[ai] Step 2 support fell back to demo text: OPENAI_API_KEY is not set on the server");
    return fallback("OPENAI_API_KEY is not set on the server");
  }

  // Current models (including gpt-6-luna) answer through /v1/responses, not chat completions.
  try {
    const result = await callResponsesApi({
      system,
      user,
      maxOutputTokens: 800,
      timeoutMs: 30000,
      totalBudgetMs: 45000,
      maxAttempts: 2,
    });
    return {
      response: result.text,
      model: result.model,
      latencyMs: result.latencyMs,
      systemPrompt: system,
      userPrompt: user,
      mocked: false,
      fallbackReason: null,
    };
  } catch (error) {
    // Demo text keeps the session usable; the reason travels to the UI and the logs.
    console.error("[ai] Step 2 support fell back to demo text:", error);
    return fallback(describeAiError(error));
  }
}
