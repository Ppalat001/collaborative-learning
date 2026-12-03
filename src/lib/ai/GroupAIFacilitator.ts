import { callResponsesApi, isRealAiConfigured, type ResponsesCallResult } from "@/lib/ai/provider";
import type { InterventionPolicy } from "@/lib/intervention/policies";
import {
  buildFacilitatorRequest,
  FACILITATOR_PROMPT_VERSION,
  getFacilitatorTemplate,
  TEMPLATE_VERSION,
} from "@/lib/intervention/prompts";
import type { CollaborationSnapshot, GroupSupportType, InterventionDecision } from "@/lib/intervention/types";
import { validateFacilitatorOutput } from "@/lib/intervention/validators";
import type { Scenario } from "@/lib/types";

/** real = model output; mock = no API key configured; template_fallback = model output rejected. */
export type AiOrigin = "real" | "mock" | "template_fallback";

/** How many model outputs a safety validator may reject before the template is used. */
export const VALIDATION_ATTEMPTS = 2;

/** Too little time left for another round trip, so the template is used instead. */
const MIN_RETRY_MS = 4000;

/**
 * Wall-clock ceiling for one piece of support, covering the retries. Someone is
 * waiting on screen, so this stays close to the policy's single-call timeout.
 */
export function generationBudgetMs(timeoutMs: number): number {
  return Math.round(timeoutMs * 1.6);
}

/** Appended to the system prompt so the second attempt can fix what the validator rejected. */
export function correctionNote(reason: string): string {
  return `Your previous attempt was rejected by an automatic safety check (${reason}). Write a new message that obeys every hard rule above. In particular, never refer to any member by name or label (not even "Member A"), never comment on who has or has not spoken, and never state or imply an answer to the scenario.`;
}

export interface GeneratedSupport {
  content: string;
  aiOrigin: AiOrigin;
  aiModel: string | null;
  promptVersion: string;
  latencyMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  /** Why a fallback was used, if it was. */
  note: string | null;
}

export type ResponsesCaller = (options: {
  system: string;
  user: string;
  maxOutputTokens: number;
  timeoutMs?: number;
  maxAttempts?: number;
  totalBudgetMs?: number;
}) => Promise<ResponsesCallResult>;

export interface FacilitatorRequest {
  policy: InterventionPolicy;
  scenario: Scenario;
  supportType: GroupSupportType;
  snapshot: CollaborationSnapshot;
  /** Neutral description of why the facilitator is speaking (never names anyone). */
  situation: string;
  previousFacilitatorTexts: string[];
  memberNames: string[];
}

export class GroupAIFacilitator {
  constructor(
    private readonly call: ResponsesCaller = callResponsesApi,
    private readonly realConfigured: () => boolean = isRealAiConfigured
  ) {}

  /** The neutral situation sentence sent to the model for a proactive decision. */
  createSharedPrompt(snapshot: CollaborationSnapshot, decision: Pick<InterventionDecision, "trigger">): string {
    if (decision.trigger === "student_requested") return "A group member asked the facilitator for this.";
    const summaries: Record<string, string> = {
      initial_silence: "The group has been connected for a while and nobody has written yet.",
      stalled_discussion: "The discussion has paused for a few minutes.",
      explicit_confusion: "A member said they are unsure how to continue.",
      unresolved_disagreement: "Members disagree and have not reached agreement yet.",
      possible_participation_imbalance: "So far the discussion has come mostly from part of the group.",
      coordination_request: "A member asked how the group should organise the work.",
    };
    const minutes = snapshot.startedAt
      ? Math.max(1, Math.round((Date.parse(snapshot.now) - Date.parse(snapshot.startedAt)) / 60000))
      : null;
    const base = summaries[decision.trigger] ?? "The group may benefit from a short process prompt.";
    return minutes ? `${base} (About ${minutes} min into the scenario.)` : base;
  }

  validateOutput(text: string, memberNames: string[], policy: InterventionPolicy) {
    return validateFacilitatorOutput(text, { maxChars: policy.facilitator.maxOutputChars, memberNames });
  }

  async generateProcessSupport(request: FacilitatorRequest): Promise<GeneratedSupport> {
    const template = getFacilitatorTemplate(request.supportType, request.scenario);
    if (!this.realConfigured()) {
      console.error(
        "[ai] Group facilitator fell back to template text: OPENAI_API_KEY is not set on the server"
      );
      return {
        content: template,
        aiOrigin: "mock",
        aiModel: "mock",
        promptVersion: TEMPLATE_VERSION,
        latencyMs: 0,
        inputTokens: null,
        outputTokens: null,
        note: "OPENAI_API_KEY is not set on the server",
      };
    }

    const prompt = buildFacilitatorRequest({
      scenario: request.scenario,
      supportType: request.supportType,
      discussion: request.snapshot.discussion,
      groupAnswer: request.snapshot.groupAnswer,
      situation: request.situation,
      previousFacilitatorTexts: request.previousFacilitatorTexts,
      limits: request.policy.facilitator,
    });

    const limits = request.policy.facilitator;
    const deadline = Date.now() + generationBudgetMs(limits.timeoutMs);
    let last: ResponsesCallResult | null = null;
    let rejection = "";
    for (let attempt = 0; attempt < VALIDATION_ATTEMPTS; attempt++) {
      const remaining = deadline - Date.now();
      if (attempt > 0 && remaining < MIN_RETRY_MS) break;
      const result = await this.call({
        system: rejection ? `${prompt.system}\n\n${correctionNote(rejection)}` : prompt.system,
        user: prompt.user,
        maxOutputTokens: limits.maxOutputTokens,
        timeoutMs: Math.min(limits.timeoutMs, remaining),
        totalBudgetMs: remaining,
        maxAttempts: 2,
      });
      last = result;
      const valid = this.validateOutput(result.text, request.memberNames, request.policy);
      if (valid.ok) {
        return {
          content: valid.value,
          aiOrigin: "real",
          aiModel: result.model,
          promptVersion: FACILITATOR_PROMPT_VERSION,
          latencyMs: result.latencyMs,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          note: null,
        };
      }
      rejection = valid.reason;
    }

    console.error(`[ai] Group facilitator output rejected: ${rejection}`);
    return {
      content: template,
      aiOrigin: "template_fallback",
      aiModel: last?.model ?? null,
      promptVersion: `${FACILITATOR_PROMPT_VERSION}+${TEMPLATE_VERSION}`,
      latencyMs: last?.latencyMs ?? null,
      inputTokens: last?.inputTokens ?? null,
      outputTokens: last?.outputTokens ?? null,
      note: `model output rejected: ${rejection}`,
    };
  }
}

export const groupFacilitator = new GroupAIFacilitator();
