import { GoogleGenerativeAI } from "@google/generative-ai";

export const DEFAULT_GEMINI_MODELS = [
  "gemini-2.5-flash",
  "gemini-flash-latest",
  "gemini-2.5-flash-lite",
  "gemini-flash-lite-latest",
] as const;

export type GeminiErrorCode =
  | "MISSING_API_KEY"
  | "INVALID_API_KEY"
  | "RATE_LIMITED"
  | "OVERLOADED"
  | "UNAVAILABLE";

export class GeminiError extends Error {
  code: GeminiErrorCode;
  userMessage: string;

  constructor(code: GeminiErrorCode, message: string, userMessage: string) {
    super(message);
    this.name = "GeminiError";
    this.code = code;
    this.userMessage = userMessage;
  }
}

function classifyGeminiError(err: unknown): GeminiError {
  if (err instanceof GeminiError) {
    return err;
  }

  const rawMsg = err instanceof Error ? err.message : String(err);
  const lower = rawMsg.toLowerCase();

  if (
    lower.includes("api_key_invalid") ||
    lower.includes("api key not valid") ||
    lower.includes("invalid api key") ||
    (lower.includes("403") && lower.includes("permission")) ||
    lower.includes("401")
  ) {
    return new GeminiError(
      "INVALID_API_KEY",
      rawMsg,
      "AI review could not authenticate with Google Gemini. Please verify GEMINI_API_KEY in your environment variables."
    );
  }

  if (
    lower.includes("429") ||
    lower.includes("quota") ||
    lower.includes("resource_exhausted") ||
    lower.includes("rate limit")
  ) {
    return new GeminiError(
      "RATE_LIMITED",
      rawMsg,
      "AI review is temporarily rate-limited by Google Gemini. Please wait a minute and try again."
    );
  }

  if (lower.includes("503") || lower.includes("overloaded")) {
    return new GeminiError(
      "OVERLOADED",
      rawMsg,
      "AI review service is temporarily overloaded. Please try again in a few minutes."
    );
  }

  return new GeminiError(
    "UNAVAILABLE",
    rawMsg,
    "AI review service is temporarily unavailable. Please try again shortly."
  );
}

function getCandidateModels(): string[] {
  const configured = process.env.GEMINI_MODEL?.trim();
  const list = configured
    ? [configured, ...DEFAULT_GEMINI_MODELS]
    : [...DEFAULT_GEMINI_MODELS];
  return Array.from(new Set(list));
}

export async function generateGeminiText(
  prompt: string,
  options?: { json?: boolean }
): Promise<{ text: string; model: string }> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new GeminiError(
      "MISSING_API_KEY",
      "GEMINI_API_KEY environment variable is not set.",
      "AI review is not configured (missing GEMINI_API_KEY). Add GEMINI_API_KEY to your environment variables and redeploy."
    );
  }

  const genAI = new GoogleGenerativeAI(apiKey);
  const models = getCandidateModels();
  let lastError: GeminiError | null = null;

  for (const modelName of models) {
    try {
      const model = genAI.getGenerativeModel({
        model: modelName,
        ...(options?.json
          ? { generationConfig: { responseMimeType: "application/json" } }
          : {}),
      });
      const result = await model.generateContent(prompt);
      const response = await result.response;
      const text = response.text();
      if (!text || !text.trim()) {
        throw new Error(`Empty response returned by model ${modelName}`);
      }
      return { text, model: modelName };
    } catch (err) {
      const classified = classifyGeminiError(err);
      lastError = classified;
      console.warn(
        `[Gemini] Model "${modelName}" failed (${classified.code}): ${classified.message}`
      );
      // Do not retry other models if the API key itself is invalid
      if (classified.code === "INVALID_API_KEY") {
        throw classified;
      }
    }
  }

  throw (
    lastError ||
    new GeminiError(
      "UNAVAILABLE",
      "All configured Gemini models failed.",
      "AI review service is temporarily unavailable."
    )
  );
}

export function extractJsonFromText<T>(raw: string): T {
  const trimmed = raw.trim();

  // Strip ```json ... ``` or ``` ... ``` wrappers if present
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;

  try {
    return JSON.parse(candidate) as T;
  } catch {
    // Fallback: extract outermost JSON object or array
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    const firstBracket = candidate.indexOf("[");
    const lastBracket = candidate.lastIndexOf("]");

    const hasObj = firstBrace !== -1 && lastBrace > firstBrace;
    const hasArr = firstBracket !== -1 && lastBracket > firstBracket;

    if (hasObj && (!hasArr || firstBrace < firstBracket)) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as T;
    }
    if (hasArr) {
      return JSON.parse(candidate.slice(firstBracket, lastBracket + 1)) as T;
    }

    throw new Error("Could not parse JSON from Gemini response.");
  }
}
