import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { GroupAIFacilitator, VALIDATION_ATTEMPTS } from "@/lib/ai/GroupAIFacilitator";
import { PersonalInterventionCoach } from "@/lib/ai/PersonalInterventionCoach";
import { isTransientAiError } from "@/lib/ai/provider";
import type { ResponsesCallResult } from "@/lib/ai/provider";
import { getPolicy } from "@/lib/intervention/policies";
import { getFacilitatorTemplate, getPrivateOfferTemplate } from "@/lib/intervention/prompts";
import { getScenarioByOrder } from "@/lib/utils/scenarios";
import { makeSnapshot } from "../helpers/fixtures";

const POLICY = getPolicy("policy-unified-1");
const SCENARIO = getScenarioByOrder(1)!;

/** Returns the queued texts in order, recording the system prompt of every call. */
function scriptedCaller(texts: string[]) {
  const systems: string[] = [];
  const call = async (options: { system: string }): Promise<ResponsesCallResult> => {
    systems.push(options.system);
    const text = texts[systems.length - 1];
    if (text === undefined) throw new Error("called more often than the script allows");
    return { text, model: "test-model", latencyMs: 5, inputTokens: 10, outputTokens: 20 };
  };
  return { call, systems };
}

function facilitatorRequest() {
  return {
    policy: POLICY,
    scenario: SCENARIO,
    supportType: "reasoning_prompt" as const,
    snapshot: makeSnapshot(),
    situation: "The discussion has paused for a few minutes.",
    previousFacilitatorTexts: [],
    memberNames: ["Alex", "Sam"],
  };
}

const privateInput = {
  policy: POLICY,
  scenario: SCENARIO,
  supportType: "hint" as const,
  snapshot: makeSnapshot(),
};

describe("AI requests reach the provider; templates are only a fallback", () => {
  test("a rejected group output is sent back to the provider instead of becoming a template", async () => {
    // "Member A" trips the singling-out check, which is easy for the model to hit
    // because the transcript it receives labels people that way.
    const scripted = scriptedCaller([
      "Member A could say what they think first.",
      "What assumptions are you all making, and what would change if one were wrong?",
    ]);
    const result = await new GroupAIFacilitator(scripted.call, () => true).generateProcessSupport(
      facilitatorRequest()
    );

    assert.equal(scripted.systems.length, 2);
    assert.equal(result.aiOrigin, "real");
    assert.equal(result.aiModel, "test-model");
    assert.match(result.content, /^What assumptions/);
    assert.match(scripted.systems[1], /rejected by an automatic safety check/);
  });

  test("the group template is used only after every attempt is rejected", async () => {
    const scripted = scriptedCaller(Array(VALIDATION_ATTEMPTS).fill("Member A has not contributed."));
    const result = await new GroupAIFacilitator(scripted.call, () => true).generateProcessSupport(
      facilitatorRequest()
    );

    assert.equal(scripted.systems.length, VALIDATION_ATTEMPTS);
    assert.equal(result.aiOrigin, "template_fallback");
    assert.equal(result.content, getFacilitatorTemplate("reasoning_prompt", SCENARIO));
    assert.match(result.note ?? "", /rejected/);
  });

  test("a provider failure is not hidden behind a group template", async () => {
    const failing = async (): Promise<ResponsesCallResult> => {
      throw new Error("provider down");
    };
    await assert.rejects(
      () => new GroupAIFacilitator(failing, () => true).generateProcessSupport(facilitatorRequest()),
      /provider down/
    );
  });

  test("a missing API key is reported as the reason for group template text", async () => {
    const scripted = scriptedCaller([]);
    const result = await new GroupAIFacilitator(scripted.call, () => false).generateProcessSupport(
      facilitatorRequest()
    );

    assert.equal(scripted.systems.length, 0);
    assert.equal(result.aiOrigin, "mock");
    assert.match(result.note ?? "", /OPENAI_API_KEY/);
  });

  test("a rejected private popup output is also retried before the template", async () => {
    const scripted = scriptedCaller([
      "The correct answer is to escalate to the supervisor.",
      "Which part of the situation feels least clear to you right now?",
    ]);
    const result = await new PersonalInterventionCoach(scripted.call, () => true).generatePrivateSupport(
      privateInput
    );

    assert.equal(scripted.systems.length, 2);
    assert.equal(result.aiOrigin, "real");
    assert.match(result.content, /^Which part/);
  });

  test("the private popup template is used only after every attempt is rejected", async () => {
    const scripted = scriptedCaller(Array(VALIDATION_ATTEMPTS).fill("The solution is to wait."));
    const result = await new PersonalInterventionCoach(scripted.call, () => true).generatePrivateSupport(
      privateInput
    );

    assert.equal(scripted.systems.length, VALIDATION_ATTEMPTS);
    assert.equal(result.aiOrigin, "template_fallback");
    assert.equal(result.content, getPrivateOfferTemplate("hint"));
  });

  test("only retryable provider problems count as transient", () => {
    for (const error of [
      Object.assign(new Error("rate limited"), { status: 429 }),
      Object.assign(new Error("bad gateway"), { status: 502 }),
      Object.assign(new Error("Request timed out"), { name: "APIConnectionTimeoutError" }),
      new Error("fetch failed"),
    ]) {
      assert.equal(isTransientAiError(error), true, error.message);
    }
    for (const error of [
      Object.assign(new Error("invalid key"), { status: 401 }),
      Object.assign(new Error("no such model"), { status: 404 }),
      new Error("Unsupported parameter: 'reasoning'"),
    ]) {
      assert.equal(isTransientAiError(error), false, error.message);
    }
  });
});
