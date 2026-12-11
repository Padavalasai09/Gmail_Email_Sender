export class GeminiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "GeminiError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function generateWithGemini(prompt: string) {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new GeminiError("Add GEMINI_API_KEY to the server environment to enable Gemini drafting.", 503);
  }

  const model = process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite";
  let response: Response;
  try {
    response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.35, maxOutputTokens: 900 },
        }),
        cache: "no-store",
        signal: AbortSignal.timeout(90_000),
      },
    );
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    throw new GeminiError(
      timedOut ? "Gemini took too long to respond. Please try again." : "Could not connect to the Gemini API.",
      timedOut ? 504 : 502,
    );
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new GeminiError("Gemini returned an unreadable response.", 502);
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new GeminiError("Gemini rejected the API key. Verify GEMINI_API_KEY and its API access.", 503);
    }
    if (response.status === 404) {
      throw new GeminiError(`Gemini model "${model}" was not found. Check GEMINI_MODEL.`, 503);
    }
    if (response.status === 429) {
      throw new GeminiError("Gemini's rate limit or quota was reached. Please try again later.", 429);
    }
    throw new GeminiError("Gemini could not generate text. Please try again.", 502);
  }

  if (!isRecord(data) || !Array.isArray(data.candidates) || !isRecord(data.candidates[0])) {
    throw new GeminiError("Gemini did not return a draft. Edit the text and try again.", 502);
  }
  const content = data.candidates[0].content;
  const parts = isRecord(content) && Array.isArray(content.parts) ? content.parts : [];
  const text = parts
    .filter(isRecord)
    .map((part) => typeof part.text === "string" ? part.text : "")
    .join("")
    .trim();
  if (!text) {
    throw new GeminiError("Gemini returned an empty suggestion. Edit the text and try again.", 502);
  }

  return text;
}
