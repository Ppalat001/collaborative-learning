import { NextResponse } from "next/server";
import { describeAiError } from "@/lib/ai/scaffold";
import { callResponsesApi, describeModelConfig, getConfiguredModel } from "@/lib/ai/provider";
import { isAdminRequest } from "@/lib/utils/admin";

/**
 * Sends one throwaway prompt to the configured provider so a researcher can tell
 * whether live AI is working before a session, instead of inferring it from the
 * text participants receive. Nothing is stored.
 */
export async function POST(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const config = describeModelConfig();
  if (config.aiMode === "mock") {
    return NextResponse.json({
      ok: false,
      configured: false,
      model: getConfiguredModel(),
      error:
        "OPENAI_API_KEY is not set on the server, so every AI request falls back to standard text. Set it under Service -> Variables and redeploy.",
    });
  }

  try {
    const result = await callResponsesApi({
      system: "You are a connectivity check. Reply with the single word OK.",
      user: "ping",
      maxOutputTokens: 16,
      timeoutMs: 20000,
      maxAttempts: 1,
    });
    return NextResponse.json({
      ok: true,
      configured: true,
      model: result.model,
      version: config.version,
      latencyMs: result.latencyMs,
      reply: result.text.slice(0, 80),
    });
  } catch (error) {
    console.error("Admin AI check failed:", error);
    return NextResponse.json({
      ok: false,
      configured: true,
      model: getConfiguredModel(),
      version: config.version,
      error: describeAiError(error),
    });
  }
}
