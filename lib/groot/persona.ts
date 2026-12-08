/**
 * Groot's persona — the system prompt — fetched from the groot API.
 *
 * The persona used to be a literal here (`GROOT_VOICE` in `./prompt.ts`). It now
 * lives in exactly one place, the groot repo's `.claude/commands/groot.md`, and
 * this repo holds no copy. The groot rung uses it server-side via
 * `{"command":"groot"}`; the Gemini and OpenRouter fallback rungs need it as
 * system text, so they fetch it from:
 *
 *   GET ${GROOT_API_URL}/v1/claude/commands/groot
 *   Authorization: Bearer ${GROOT_API_TOKEN}
 *   200 → { name, prompt, sha256 }
 *
 * ## Caching, and why a stale persona beats none
 *
 * Kept in module memory for {@link PERSONA_TTL_MS}. A failed refresh keeps
 * serving the last good value: the persona changes rarely, and the groot box
 * being asleep or down is exactly when the fallback rungs are needed. Only a
 * process that has *never* fetched it returns `null`, and the ladder then skips
 * the fallback rungs so the route serves the intent table, since a model with no
 * persona would answer out of character and in a format `parseMoodReply` does
 * not expect.
 *
 * Never throws. Never logs the token.
 */

import { isRecord } from "./llm-types";

/** How long a fetched persona is trusted before a refresh is attempted. */
const PERSONA_TTL_MS = 10 * 60_000;

/**
 * Per-fetch budget. Short because it is spent inside `LADDER_BUDGET_MS`, ahead
 * of a Gemini call the visitor is waiting on. A cold Render box will not answer
 * within it, and the cached value (if any) covers that case.
 */
const PERSONA_TIMEOUT_MS = 4000;

let cached: { prompt: string; fetchedAt: number } | null = null;

/**
 * The current persona text, or `null` if it has never been fetched successfully
 * (unconfigured, unreachable since boot, or a bad response every time).
 */
export async function getGrootPersona(): Promise<string | null> {
  if (cached && Date.now() - cached.fetchedAt < PERSONA_TTL_MS) {
    return cached.prompt;
  }

  // Read per call, like every other provider setting in `./llm.ts`.
  const baseUrl = process.env.GROOT_API_URL?.trim();
  const token = process.env.GROOT_API_TOKEN?.trim();
  if (!baseUrl || !token) return cached?.prompt ?? null;

  try {
    const response = await fetch(
      `${baseUrl.replace(/\/+$/, "")}/v1/claude/commands/groot`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(PERSONA_TIMEOUT_MS),
        cache: "no-store",
      },
    );

    if (!response.ok) {
      console.error(
        `[groot/persona] HTTP ${response.status} fetching the persona — ${cached ? "keeping the cached one" : "no persona available"}`,
      );
      return cached?.prompt ?? null;
    }

    const payload: unknown = await response.json();
    const prompt =
      isRecord(payload) && typeof payload.prompt === "string" ? payload.prompt.trim() : "";

    if (!prompt) {
      console.error("[groot/persona] 200 with no prompt — ignoring it");
      return cached?.prompt ?? null;
    }

    cached = { prompt, fetchedAt: Date.now() };
    return prompt;
  } catch (error) {
    const name = (error as { name?: string } | null)?.name ?? "error";
    console.error(
      `[groot/persona] fetch failed (${name}) — ${cached ? "keeping the cached one" : "no persona available"}`,
    );
    return cached?.prompt ?? null;
  }
}
