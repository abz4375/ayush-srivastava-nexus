import {
  agyConfigured,
  agyCookie,
  agyCreateSession,
  agyJson,
  agyRateLimited,
  AGY_TTL_SECONDS,
} from "@/lib/groot/agy";

/**
 * `POST /api/groot/agy/login` — start a visitor sign-in.
 *
 * Creates an upstream agy session and stores its id in the httpOnly
 * `groot_agy_sid` cookie, for 15 minutes, which is long enough to finish the
 * Google flow. Only `login_url` goes back to the browser; the session id never
 * does. See `lib/groot/agy.ts`.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  if (agyRateLimited(request)) return agyJson({ ok: false, error: "rate_limited" }, 429);
  if (!agyConfigured()) return agyJson({ ok: false, error: "unavailable" }, 503);

  const created = await agyCreateSession();
  if (created.ok === false || typeof created.data?.login_url !== "string" || !created.data.session_id) {
    return agyJson({ ok: false, error: "unavailable" }, 503);
  }

  return agyJson(
    { ok: true, login_url: created.data.login_url },
    200,
    agyCookie(created.data.session_id, AGY_TTL_SECONDS),
  );
}
