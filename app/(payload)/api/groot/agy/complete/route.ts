import {
  CompleteSchema,
  agyComplete,
  agyCookie,
  agyJson,
  agyRateLimited,
  clearAgyCookie,
  readAgyCookie,
  secondsUntil,
} from "@/lib/groot/agy";

/**
 * `POST /api/groot/agy/complete` `{ code }` — finish a visitor sign-in.
 *
 * The visitor pastes the code Google showed them. On success the cookie's
 * lifetime is reset to the session's real expiry (15 minutes from login).
 * `invalid_code` keeps the cookie so they can paste again. `unknown_session` and
 * `session_expired` clear it, and the widget restarts from the sign-in button.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return agyJson({ ok: false, error: "bad_request" }, 400);
  }
  // Validation before the limiter, as in `/api/groot`.
  const parsed = CompleteSchema.safeParse(body);
  if (!parsed.success) return agyJson({ ok: false, error: "bad_request" }, 400);
  if (agyRateLimited(request)) return agyJson({ ok: false, error: "rate_limited" }, 429);

  const sid = readAgyCookie(request);
  if (!sid) return agyJson({ ok: false, error: "session_expired" }, 410);

  const done = await agyComplete(sid, parsed.data.code);
  if (done.ok === false) {
    if (done.code === "invalid_code") return agyJson({ ok: false, error: "invalid_code" }, 400);
    if (done.status === 404 || done.status === 410) {
      return agyJson({ ok: false, error: "session_expired" }, 410, clearAgyCookie());
    }
    return agyJson({ ok: false, error: "unavailable" }, 503);
  }

  const ttl = secondsUntil(done.data.expires_at);
  return agyJson(
    { ok: true, authenticated: true, expires_at: done.data.expires_at },
    200,
    agyCookie(sid, ttl),
  );
}
