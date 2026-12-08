/**
 * Prompt construction for the LLM path.
 *
 * Pure functions, no I/O, no env access — so the wording of the voice is
 * testable without a network call and without a key. `app/(payload)/api/groot`
 * owns the actual provider requests.
 *
 * ## Why the LLM exists at all
 *
 * The intent table in `intents.ts` answers everything it was written to answer,
 * for free, instantly, identically every time. It does not answer anything else.
 * So the LLM is not a smarter version of the table — it is the thing that runs
 * *after* the table has already said "I don't have this". Its job is to be
 * conversational about a bounded set of facts, not to be a search engine.
 *
 * That is why the instruction below spends most of its length on refusal. The
 * failure mode for a portfolio assistant is not "too terse", it is a confident
 * invention about someone's employer.
 */

import { type EmotionId, DEFAULT_EMOTION, moodBrief } from "./emotion";

/**
 * The authoritative facts. If the model says anything about Ayush that is not
 * here, it invented it.
 *
 * MUST stay in sync with the terminal intents in `intents.ts`. The table is what
 * a visitor gets for a known command and the model is what they get for
 * everything else, so a fact that lives in only one of the two produces two
 * different answers to the same question. When changing one, change the other.
 */
export const SITE_FACTS = `Ayush Srivastava — B.Tech, IIITDM Jabalpur. Undergraduate coursework in the standard CS/AI range.

Current role: Associate Software Engineer at IndiaMART InterMESH, on the WhatsApp Seller Bot team. He has a full-time role and is not actively job-hunting.

Previous role: full-stack software development internship.

Project 1 — IM Kree: an AI incident-investigation engine he built. It cut root-cause analysis from roughly two days down to minutes.

Project 2 — a hotel recommender built on web mining.

Project 3 — TeamUp: a full-stack collaboration application.

Project 4 — IWDS: a wireless environmental monitoring system, built at IIITDM Jabalpur.

Languages: Python, TypeScript, JavaScript, Go, C++, PHP.

AI and tooling: LangGraph, Langfuse, Google ADK, n8n, RAG pipelines.

Frameworks: Next.js, React, Node, FastAPI, Django, Flask.

Databases: Postgres, MongoDB, MySQL, Firebase.

Location: based in India, works on IST. Most of the work is async-friendly, so remote is fine.

Availability: not actively looking, but open to the right opportunity. A clear, specific problem is far more likely to get a reply than a generic note.

Contact: a short form on this site reaches his inbox directly — name, email, and a line about the work.`;

export const SLASH_COMMANDS = `/projects  /experience  /skills  /contact  /availability  /education  /location  /who  /help  /clear`;

/** Transcript turn shape. Mirrors `ChatMessage` but carries only what a model needs. */
export interface PromptTurn {
  from: "visitor" | "groot";
  text: string;
}

/**
 * The whole session, oldest first.
 *
 * Capped at {@link MAX_TRANSCRIPT_TURNS}. Uncapped, cost and latency grow
 * without bound for a visitor who keeps talking, and the earliest turns stop
 * changing the answer well before that. The cap is applied to *turns*, not
 * characters, so one long paste cannot silently evict the entire conversation.
 */
export const MAX_TRANSCRIPT_TURNS = 12;

function formatTranscript(turns: readonly PromptTurn[], agentName: string): string {
  if (turns.length === 0) return "(no conversation yet — this is the first message)";
  return turns
    .slice(-MAX_TRANSCRIPT_TURNS)
    .map((turn) => `${turn.from === "visitor" ? "visitor" : agentName}: ${turn.text}`)
    .join("\n");
}

/**
 * The user-turn content: facts, then commands, then the session, then the
 * actual question last.
 *
 * Order matters. The question goes at the end because that is the position a
 * model attends to most, and because the transcript contains the same visitor
 * line again — putting it first would read as the instruction rather than as
 * the question.
 */
export function buildAnswerPrompt(args: {
  question: string;
  turns: readonly PromptTurn[];
  agentName: string;
  emotion?: EmotionId;
}): string {
  return [
    "MOOD",
    ...moodBrief(args.emotion ?? DEFAULT_EMOTION),
    "",
    "CONTEXT — the authoritative facts about Ayush. This is all you know.",
    SITE_FACTS,
    "",
    "COMMANDS THE VISITOR CAN USE",
    SLASH_COMMANDS,
    "",
    "CONVERSATION SO FAR",
    formatTranscript(args.turns, args.agentName),
    "",
    "THE VISITOR'S QUESTION",
    args.question,
  ].join("\n");
}

/**
 * Instruction for classifier.dev: given the session, does answering this need a
 * model, or can the fixed command table handle it?
 *
 * ## The transcript must NOT go in here
 *
 * classifier.dev caps `instructions` at **4,000 characters**, enforced
 * server-side. Twelve turns of conversation blows through that comfortably, and
 * the failure is a 400 `dimension_context_too_large`-class error on *every*
 * message — not a graceful degradation. So the criteria live here (a few hundred
 * characters, constant length) and the conversation goes in the separate `input`
 * field, which allows 32,000 characters per input.
 *
 * Keep this function's output constant-length. It is the one part of the prompt
 * that has a hard external limit.
 */
export function buildRouteInstruction(args: { agentName: string }): string {
  return [
    `You route messages for a portfolio website assistant. ${args.agentName} answers some messages from a fixed lookup table and sends the rest to a language model.`,
    "",
    "Choose the fixed table when the newest visitor turn is a request for a specific, already-written section of the site: projects, work history, skills, tech stack, education, location, availability, contact details, or who the site belongs to. Also choose it for greetings, thanks, goodbyes, and for anything that is a slash command.",
    "",
    "Choose the language model when the turn needs a real conversational answer: a follow-up that depends on earlier turns, a comparison, a judgement, a multi-part question, or anything the table has no written answer for.",
    "",
    "Judge only the newest visitor turn. Earlier turns are context only — do not re-route a message because of what was said before it.",
    "If the conversation alone does not settle it, choose the answer you would defend.",
  ].join("\n");
}

/**
 * The classifier's `input`: the session, then the turn being routed.
 *
 * The newest turn is last and marked, because the instruction explicitly tells
 * the classifier to judge only that turn. Without the marker it tends to route
 * on the opening question of a long session instead of the actual reply.
 */
export function buildRouteInput(args: {
  turns: readonly PromptTurn[];
  question: string;
  agentName: string;
}): string {
  return [
    "CONVERSATION SO FAR",
    formatTranscript(args.turns, args.agentName),
    "",
    "TURN TO ROUTE",
    args.question,
  ].join("\n");
}

/**
 * Two labels, which is classifier.dev's minimum.
 *
 * Neither is a "none of the above" bucket on purpose — the research is explicit
 * that a label set needs a genuine outcome for every input, and here both
 * outcomes are real: something always happens, the only question is which.
 */
export const ROUTE_LABELS = [
  "the fixed command table can answer this",
  "this needs a written conversational answer",
] as const;

/** Label that means "hand it to the model". */
export const ROUTE_LABEL_MODEL = ROUTE_LABELS[1];

/**
 * Confidence needed before the deterministic answer is trusted.
 *
 * classifier.dev's own docs put 0.9 at "act on it" (measured right 82-92% of the
 * time depending on the task) and note that below 0.5 it is right only ~29% of the
 * time. 0.85 sits just under the action threshold because the cost of being
 * wrong is asymmetric and cheap: routing a message the table *could* have
 * answered to the model produces a worse but still correct answer, whereas
 * wrongly trusting the table produces a wrong one with no recovery.
 *
 * A null confidence means the provider returned no score at all. That is treated
 * as "not confident" and routes to the model — never as a zero.
 */
export const ROUTE_CONFIDENCE_THRESHOLD = 0.85;
