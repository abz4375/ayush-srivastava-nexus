/**
 * The provider ladder, and the only surface the route knows about.
 *
 * `app/(payload)/api/groot/route.ts` imports `askGroot` from here and nothing
 * else. It hands over a question and gets back a `LlmResult` — a reply or a
 * reason, never an exception — because the caller's answer to every possible
 * failure is the same: send the intent table's reply instead.
 *
 * ## Shape of the ladder
 *
 *   groot API   our self-hosted Claude Haiku box — see ./groot-api.ts
 *   Gemini   gemini-2.5-flash-lite → gemini-3.5-flash-lite
 *   OpenRouter  four free models, swept and chosen — see ./openrouter.ts
 *
 * Providers are tried in that order, model by model, and each attempt is one
 * HTTP request with its own budget. The order is the design:
 *
 *   - **The groot API first because it is ours.** It fronts Claude Haiku on a
 *     subscription, so a reply costs nothing per call, and it is the strongest
 *     instruction-follower on the ladder. It is also a single free-tier Render
 *     box that cold-starts after idling, so it is the *least* reliable rung —
 *     which is why every failure from it, misconfiguration included, advances
 *     to Gemini instead of ending the request.
 *   - **Gemini next because it is the better of the two hosted fallbacks.** The
 *     persona is an instruction-following prompt about a fixed set of facts, and
 *     a paid flash-lite model follows it. It also keeps the visitor's transcript off a
 *     third party that aggregates it for a public leaderboard.
 *   - **OpenRouter last because its allowance is 50 requests a day, shared
 *     across every free model.** It is a genuine fallback for a Gemini outage
 *     and a way to keep answering after Gemini's quota is gone, but it is not a
 *     capacity plan, and nothing should ever reach it while Gemini is healthy.
 *
 * ## Two keys, and why one missing key does not end the request
 *
 * The keys are independent. They are provisioned separately, they have separate
 * quotas, and either can be absent, exhausted or revoked while the other works —
 * which is the exact situation a fallback provider exists to survive. So a
 * missing key *skips its provider* instead of failing the request, and only
 * having no key for every provider returns `no_key`.
 *
 * Keys are read per call rather than at module scope, so the value comes from the
 * runtime environment rather than from whenever the module happened to be first
 * evaluated — the old Gemini-only code did the same, and it is why adding a key
 * to the deployment takes effect without a rebuild.
 *
 * The groot rung needs *both* `GROOT_API_URL` and `GROOT_API_TOKEN`; either
 * alone skips it. The route enables the model path when any provider is
 * configured, so a groot-only deployment is a real configuration.
 *
 * ## Three outcomes, and only one of them continues
 *
 * Every provider client resolves to the same `CallOutcome`:
 *
 *   - `ok` — return it. The first model that answers wins; nothing downstream
 *     gets to improve on a reply the visitor is already waiting for.
 *   - `advance` — the failure is about *this model*, so try the next one. 404, 429
 *     and the 5xx family. See `ADVANCE_ON_STATUS`; the 429 case is the one that
 *     matters, because a quota error is exactly when another model helps.
 *   - `failed` — return it immediately, for the whole request. 400/401/403, a
 *     timeout, a network failure, an empty reply, and `unusable_finish`.
 *
 * `unusable_finish` being terminal across providers is deliberate and is the
 * reason the ladder cannot leak a blocked answer: a `SPII` or `SAFETY` verdict is
 * about the content of the prompt, not about which vendor read it, so it would
 * come back from OpenRouter too. The same reasoning rejects a reply the provider
 * truncated mid-sentence. In both cases the correct answer is the table's, and the
 * cheapest way to get it is to stop.
 *
 * ## Where the file boundaries are
 *
 * The request shapes, the response parsing and the vendor-specific reasoning all
 * live in the provider modules — `./gemini.ts` and `./openrouter.ts`. This file
 * owns only the ordering and the key handling, because those are the parts where
 * a third provider would force a change. The shared vocabulary is in
 * `./llm-types.ts`, so no provider module has to import another to satisfy the
 * ladder's type.
 */

import { parseMoodReply } from "./emotion";
import { GROOT_MODELS, callGemini } from "./gemini";
import { GROOT_API_MODEL, callGrootApi } from "./groot-api";
import { getGrootPersona } from "./persona";
import { type AskArgs, type CallOutcome, type LlmResult } from "./llm-types";
import { OPENROUTER_MODELS, callOpenRouter } from "./openrouter";

/**
 * Re-exported so the route keeps one import path for the whole surface. These
 * live in `./llm-types` because both providers produce them; nothing about them
 * is Gemini-specific any more, and re-exporting keeps `@/lib/groot/llm` the only
 * module the route has to know about.
 */
export type {
  AskArgs,
  LlmAnswer,
  LlmFailure,
  LlmFailureResult,
  LlmResult,
} from "./llm-types";

/**
 * Ceiling on the whole ladder, not on one attempt.
 *
 * Six models at `LLM_TIMEOUT_MS` apne apne is 48 seconds of a visitor watching
 * a blinking cursor, which is worse than the table's honest "groot does not know
 * that". Per-attempt timeouts do not prevent that — they *enable* it, because a
 * timeout is what lets the next rung start.
 *
 * So the ladder also carries a deadline, checked before each new attempt. It is
 * generous enough that a healthy provider has never been cut off (measured: ~1s
 * for a 2.5 reply, ~1-3s for the OpenRouter models) and short enough that the
 * worst case is a few seconds of waiting followed by the table's answer.
 */
const LADDER_BUDGET_MS = 24_000;
// Raised from 16s when the groot API became the first rung. Its own timeout is
// `GROOT_API_TIMEOUT_MS` (12s, sized for Render cold starts); at 16s a cold groot
// rung would leave Gemini 4s, and one slow Gemini attempt would exhaust it. 24s
// leaves Gemini's two models a full `LLM_TIMEOUT_MS` between them after a groot
// timeout.
// The fallback rungs' persona fetch (`./persona.ts`, 4s cap, usually
// a cache hit) is also spent inside this budget. The healthy path is unchanged: the first rung that answers returns.

/**
 * One rung: the model, and a call already bound to that model and its key.
 *
 * The model is closed over rather than passed to `run` so both providers can keep
 * their own id type — `GrootModel` and `OpenRouterModel` are different unions,
 * and a single `(model: string, ...)` signature would flatten them for no gain.
 */
interface Attempt {
  /** Which module produced it, for the log line when the ladder gives up. */
  provider: "groot" | "gemini" | "openrouter";
  model: string;
  /**
   * `system` is the persona from `getGrootPersona()`, passed only to the
   * fallback rungs; the groot rung ignores it because its server owns the
   * persona.
   */
  run: (args: AskArgs, system: string) => Promise<CallOutcome>;
}

/**
 * Ask the model, in Groot's voice, about the visitor's question.
 *
 * `turns` is the session so far and is truncated inside `buildAnswerPrompt`, so
 * a long conversation cannot grow the request without bound.
 *
 * Resolves to `LlmResult`. Every failure — including a missing key, a timeout, a
 * blocked prompt and a deprecation 404 — is a value, never an exception.
 *
 * Bounded by `LADDER_BUDGET_MS` across all providers, so a visitor is never left
 * waiting on a six-model chain.
 */
export async function askGroot(
  args: AskArgs,
  /**
   * `guest`: the visitor chose "Continue without signing in", and their answers
   * should come from the site's Gemini key. The groot (Claude) rung is skipped,
   * but only when a Gemini key exists; otherwise the normal ladder runs, since
   * a guest still deserves an answer.
   */
  options: { guest?: boolean } = {},
): Promise<LlmResult> {
  // Read per call rather than at module scope so the key is picked up from the
  // runtime environment instead of from whenever the module happened to be first
  // evaluated.
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  const openRouterKey = process.env.OPENROUTER_API_KEY?.trim();
  const grootUrl = process.env.GROOT_API_URL?.trim();
  const grootToken = process.env.GROOT_API_TOKEN?.trim();

  const attempts: Attempt[] = [];

  // First, and only when both halves are set: a URL without a token is a
  // guaranteed 401, and a 401 every request is a 12s tax on nobody's benefit.
  if (grootUrl && grootToken && !(options.guest && geminiKey)) {
    attempts.push({
      provider: "groot",
      model: GROOT_API_MODEL,
      run: (a) => callGrootApi(grootUrl, grootToken, a),
    });
  }

  if (geminiKey) {
    for (const model of GROOT_MODELS) {
      attempts.push({
        provider: "gemini",
        model,
        run: (a, sys) => callGemini(model, geminiKey, a, sys),
      });
    }
  }

  if (openRouterKey) {
    for (const model of OPENROUTER_MODELS) {
      attempts.push({
        provider: "openrouter",
        model,
        run: (a, sys) => callOpenRouter(model, openRouterKey, a, sys),
      });
    }
  }

  // Reached only when every provider was skipped, i.e. neither key is usable.
  // Checking the built list rather than the two keys means an empty model list
  // cannot produce a ladder that silently answers nothing.
  //
  // Not an error. The site is expected to work as a pure lookup table with no
  // keys configured, and the route turns this into the deterministic reply.
  if (attempts.length === 0) {
    return { ok: false, reason: "no_key" };
  }

  let lastAdvanced: Attempt["provider"] | null = null;
  /** `undefined` = not fetched yet this request; `null` = fetched, none available. */
  let persona: string | null | undefined;

  const startedAt = Date.now();

  for (const attempt of attempts) {
    // Checked *before* starting an attempt, not after one finishes: an attempt
    // that begins with 200ms of budget left would be allowed to spend its full
    // `LLM_TIMEOUT_MS` anyway, which is the hang this deadline exists to stop.
    const spent = Date.now() - startedAt;
    if (spent >= LADDER_BUDGET_MS) {
      console.error(
        `[groot/llm] ladder budget of ${LADDER_BUDGET_MS}ms spent after ${attempts.indexOf(attempt)} attempts — falling back to the table`,
      );
      return { ok: false, reason: "timeout", detail: String(spent) };
    }

    // The persona is fetched lazily, at most once per request, and only when a
    // fallback rung is actually reached: a healthy groot rung never pays for it.
    // It is spent inside the ladder budget because the clock above already runs.
    if (attempt.provider !== "groot" && persona === undefined) {
      persona = await getGrootPersona();
    }
    // No persona has ever been fetched. A fallback model without it would answer
    // out of character and outside the mood-line format, so stop and let the
    // route serve the intent table. See `./persona.ts`.
    if (attempt.provider !== "groot" && persona === null) {
      console.error(
        "[groot/llm] no persona available for the fallback rungs — falling back to the table",
      );
      return { ok: false, reason: "model_unavailable" };
    }

    const outcome = await attempt.run(args, persona ?? "");

    if (outcome.kind === "ok") {
      const { text, emotion, emoji } = parseMoodReply(outcome.text);
      if (!text) return { ok: false, reason: "empty" };
      return { ok: true, text, emotion, emoji, model: attempt.model };
    }

    // This model is gone or out of quota. The next rung has its own budget, so
    // try it — see the file comment on why 429 has to land here.
    if (outcome.kind === "advance") {
      // Kept so the exhaustion log below can name which provider ran out of
      // models, which is the first question anyone asks about a
      // `model_unavailable` at 3am.
      lastAdvanced = attempt.provider;
      continue;
    }

    // Terminal for the whole request. See the file comment.
    return { ok: false, reason: outcome.failure, detail: outcome.detail };
  }

  // Every configured model refused us for a model-specific reason — all gone, or
  // all out of quota. Adding more ids is the only fix, and there is nothing for
  // the route to do but fall back to the table.
  console.error(
    `[groot/llm] all ${attempts.length} configured models advanced (last: ${lastAdvanced}) — falling back to the table`,
  );
  return { ok: false, reason: "model_unavailable" };
}
