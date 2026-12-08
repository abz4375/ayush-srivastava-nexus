/**
 * Client for the self-hosted groot API — the first rung of the ladder.
 *
 * The groot API is a small server of ours that fronts Claude (Haiku) and
 * exposes one endpoint:
 *
 *   POST ${GROOT_API_URL}/v1/claude/chat
 *   Authorization: Bearer ${GROOT_API_TOKEN}
 *   { "command": "groot", "prompt": string }      prompt ≤ 20000 chars
 *   200 → { ok: true, text, model, duration_ms, cost_usd }
 *   404 { error: { code: "unknown_command" } } → the server has no `groot` command
 *
 * ## The persona lives on the server
 *
 * No system text is sent. The server owns the master prompt as a slash command,
 * and its canonical copy is `.claude/commands/groot.md` in the groot repo.
 * `prompt` is still `buildAnswerPrompt(...)`, the same user turn Gemini gets.
 *
 * Gemini and OpenRouter use the same file: they fetch it as system text via
 * `getGrootPersona()` in `./persona.ts`. One copy, so every rung speaks the
 * mood-line format `parseMoodReply` expects.
 *
 * ## Nothing here is terminal
 *
 * Unlike `./gemini.ts`, every failure from this client resolves to `advance`,
 * including 400/401/403/422. The reasoning is about what this rung *is*: a
 * single self-hosted box on Render's free tier, sitting in front of two paid
 * providers that are independent of it. A misconfigured token or a contract
 * drift on our own server says nothing about whether Gemini can answer, so it
 * must not cost the visitor Gemini's answer. Those statuses are logged loudly
 * instead — they are operator bugs, and a log line is where an operator looks.
 *
 * ## Its own timeout, shorter than a cold start
 *
 * Render's free tier spins an idle service down and takes ~60s to wake it. We
 * do not wait for that: {@link GROOT_API_TIMEOUT_MS} is 12s, the request that
 * timed out still wakes the box for the next visitor, and this visitor falls
 * through to Gemini. The ladder budget in `./llm.ts` is sized so a full groot
 * timeout still leaves Gemini a real attempt.
 *
 * ## What is never logged
 *
 * The bearer token and the visitor's text. Log lines carry only status codes
 * and durations.
 */

import { type AskArgs, type CallOutcome, isRecord } from "./llm-types";
import { buildAnswerPrompt } from "./prompt";

/**
 * Per-attempt budget for the groot API. Longer than `LLM_TIMEOUT_MS` because the
 * server spawns a CLI per request and is slower than a hosted API even warm, but
 * far shorter than a Render cold start — see the file comment.
 */
export const GROOT_API_TIMEOUT_MS = 12_000;

/** The server rejects a prompt past this length with a 422. */
const MAX_FIELD_CHARS = 20_000;

/** The id the ladder reports in `LlmAnswer.model` when this rung answers. */
export const GROOT_API_MODEL = "groot-api/claude-haiku";

/**
 * One attempt against the groot API. Never throws, and never returns `failed`.
 */
export async function callGrootApi(
  baseUrl: string,
  token: string,
  args: AskArgs,
): Promise<CallOutcome> {
  // Trailing slash tolerated so `GROOT_API_URL=https://host/` works as written.
  const url = `${baseUrl.replace(/\/+$/, "")}/v1/claude/chat`;

  const prompt = buildAnswerPrompt({
    question: args.question,
    turns: args.turns,
    agentName: args.agentName,
    emotion: args.emotion,
  });

  // Truncated rather than sent to a guaranteed 422. `buildAnswerPrompt` already
  // caps the transcript, so this only bites on a pathological single message.
  const body = {
    command: "groot",
    prompt: prompt.slice(0, MAX_FIELD_CHARS),
  };

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(GROOT_API_TIMEOUT_MS),
      cache: "no-store",
    });

    if (!response.ok) {
      const status = response.status;
      // A 404 can mean a wrong base URL, or a server that is up but has no
      // `groot` command (`.claude/commands/groot.md` missing from the deploy).
      // The body tells the two apart, and the log line should say which.
      if (status === 404) {
        const errBody: unknown = await response.json().catch(() => null);
        if (isRecord(errBody) && (errBody.error === "unknown_command" || (isRecord(errBody.error) && errBody.error.code === "unknown_command"))) {
          console.error(
            "[groot/groot-api] 404 unknown_command — the server has no `groot` slash command (.claude/commands/groot.md missing from the deploy?); trying the next provider",
          );
          return { kind: "advance", status };
        }
      }
      // Our own misconfiguration — wrong token, wrong URL, contract drift. Loud,
      // because nothing else will tell anyone; still `advance`, because Gemini
      // does not depend on any of it. See the file comment.
      if ([400, 401, 403, 404, 422].includes(status)) {
        console.error(
          `[groot/groot-api] HTTP ${status} — check GROOT_API_URL / GROOT_API_TOKEN and the server contract; trying the next provider`,
        );
      } else {
        // 429 busy, 502/503 upstream down, 504 upstream timeout, Render errors.
        console.error(`[groot/groot-api] HTTP ${status} — trying the next provider`);
      }
      return { kind: "advance", status };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      console.error("[groot/groot-api] 200 with a non-JSON body — trying the next provider");
      return { kind: "advance", status: 502 };
    }

    const text =
      isRecord(payload) && payload.ok === true && typeof payload.text === "string"
        ? payload.text.trim()
        : "";

    if (!text) {
      console.error("[groot/groot-api] 200 with no text — trying the next provider");
      return { kind: "advance", status: 502 };
    }

    return { kind: "ok", text };
  } catch (error) {
    const name = (error as { name?: string } | null)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      // Most often a Render cold start. The request still wakes the box.
      console.error(
        `[groot/groot-api] timed out after ${GROOT_API_TIMEOUT_MS}ms (cold start?) — trying the next provider`,
      );
      return { kind: "advance", status: 408 };
    }
    // Message only: the error object can carry the request, and with it the
    // Authorization header.
    console.error(
      `[groot/groot-api] request failed (${name ?? "error"}: ${(error as Error | null)?.message ?? "unknown"}) — trying the next provider`,
    );
    return { kind: "advance", status: 503 };
  }
}
