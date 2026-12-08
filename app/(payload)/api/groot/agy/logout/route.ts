import { agyDelete, agyJson, agyRateLimited, clearAgyCookie, readAgyCookie } from "@/lib/groot/agy";

/**
 * `POST /api/groot/agy/logout` — sign out and delete the upstream session.
 *
 * The cookie is cleared whatever upstream says. A failed DELETE still expires
 * on its own 15-minute TTL, and the visitor asked to be signed out *here*.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  if (agyRateLimited(request)) return agyJson({ ok: false, error: "rate_limited" }, 429);
  const sid = readAgyCookie(request);
  if (sid) await agyDelete(sid);
  return agyJson({ ok: true }, 200, clearAgyCookie());
}
