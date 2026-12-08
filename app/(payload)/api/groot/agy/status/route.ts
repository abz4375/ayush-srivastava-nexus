import { agyConfigured, agyJson, agyRateLimited, agyStatus, clearAgyCookie, readAgyCookie } from "@/lib/groot/agy";

/**
 * `GET /api/groot/agy/status` — whether this browser is signed in.
 *
 * `{ authenticated, expires_at }`. No cookie means signed out with no upstream
 * call. A session the server no longer knows clears the cookie.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  // `available: false` hides the sign-in strip on deployments without the groot API.
  if (!agyConfigured()) return agyJson({ ok: true, available: false, authenticated: false, expires_at: null });
  const sid = readAgyCookie(request);
  if (!sid) return agyJson({ ok: true, authenticated: false, expires_at: null });
  if (agyRateLimited(request)) return agyJson({ ok: false, error: "rate_limited" }, 429);

  const status = await agyStatus(sid);
  if (status.ok === false) {
    if (status.status === 404 || status.status === 410) {
      return agyJson({ ok: true, authenticated: false, expires_at: null }, 200, clearAgyCookie());
    }
    return agyJson({ ok: false, error: "unavailable" }, 503);
  }
  return agyJson({
    ok: true,
    authenticated: status.data.authenticated === true,
    expires_at: status.data.expires_at ?? null,
  });
}
