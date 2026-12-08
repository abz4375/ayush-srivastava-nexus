/**
 * Visitor sign-in through the groot API's agy (Antigravity) sessions.
 *
 * A visitor can sign in with their own Google account, and Groot then replies
 * through *their* account instead of the site's providers. The groot API owns
 * the login. This module is the server-side client for it, plus the cookie
 * that ties a browser to one upstream session.
 *
 *   POST   /v1/agy/sessions                 → { session_id, login_url, expires_at }
 *   POST   /v1/agy/sessions/{id}/complete   { code } → { authenticated, expires_at }
 *   GET    /v1/agy/sessions/{id}            → { authenticated, expires_at }
 *   DELETE /v1/agy/sessions/{id}            → 204
 *   POST   /v1/agy/chat  { session_id, command: "groot", prompt }
 *
 * ## The session id never reaches client JS
 *
 * Every call is server-to-server with `GROOT_API_TOKEN`. The browser holds only
 * an httpOnly cookie, {@link AGY_COOKIE}, and every route that reads it is in
 * `app/(payload)/api/groot/`. Anything that can read `document.cookie` cannot
 * read the session id, and so cannot hand it to anyone else.
 *
 * ## Failures are values
 *
 * Like the provider clients, nothing here throws. Upstream errors come back as
 * `{ ok: false, status, code }` so the route can tell `login_required` from an
 * outage. The token and visitor text are never logged.
 */

import { z } from "zod";

import { isRecord } from "./llm-types";

/** httpOnly cookie holding the upstream session id. */
export const AGY_COOKIE = "groot_agy_sid";

/** Upstream TTL: 15 minutes, absolute, from login. Also the pre-login cookie life. */
export const AGY_TTL_SECONDS = 15 * 60;

/** Session control calls are quick. A cold Render box will not meet this. */
const CONTROL_TIMEOUT_MS = 10_000;

/** The chat call runs a model through the visitor's account; same budget as the groot rung. */
const CHAT_TIMEOUT_MS = 20_000;

export type AgyResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; code: string };

/** `{ code }` from the visitor. Codes are short; 512 is a guard, not a format. */
export const CompleteSchema = z.object({ code: z.string().trim().min(1).max(512) });

/** True when the groot API is configured at all. Without it, sign-in is not offered. */
export function agyConfigured(): boolean {
  return Boolean(process.env.GROOT_API_URL?.trim() && process.env.GROOT_API_TOKEN?.trim());
}

async function call<T>(
  method: string,
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<AgyResult<T>> {
  const baseUrl = process.env.GROOT_API_URL?.trim();
  const token = process.env.GROOT_API_TOKEN?.trim();
  if (!baseUrl || !token) return { ok: false, status: 503, code: "not_configured" };

  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, "")}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });

    if (response.status === 204) return { ok: true, data: {} as T };

    const payload: unknown = await response.json().catch(() => null);

    if (!response.ok) {
      // `{"error":{"code":"..."}}`. Only the code is kept, never the message.
      const error = isRecord(payload) ? payload.error : undefined;
      const code = isRecord(error) && typeof error.code === "string" ? error.code : "http";
      console.error(`[groot/agy] ${method} ${path.split("/").slice(0, 4).join("/")} → HTTP ${response.status} ${code}`);
      return { ok: false, status: response.status, code };
    }

    return { ok: true, data: payload as T };
  } catch (error) {
    const name = (error as { name?: string } | null)?.name ?? "error";
    const timedOut = name === "TimeoutError" || name === "AbortError";
    console.error(`[groot/agy] ${method} failed (${name})`);
    return { ok: false, status: timedOut ? 504 : 503, code: timedOut ? "timeout" : "network" };
  }
}

const enc = encodeURIComponent;

export const agyCreateSession = () =>
  call<{ session_id: string; login_url: string; expires_at: string }>(
    "POST", "/v1/agy/sessions", {}, CONTROL_TIMEOUT_MS,
  );

export const agyComplete = (id: string, code: string) =>
  call<{ session_id: string; authenticated: boolean; expires_at: string }>(
    "POST", `/v1/agy/sessions/${enc(id)}/complete`, { code }, CONTROL_TIMEOUT_MS,
  );

export const agyStatus = (id: string) =>
  call<{ authenticated: boolean; expires_at: string }>(
    "GET", `/v1/agy/sessions/${enc(id)}`, undefined, CONTROL_TIMEOUT_MS,
  );

export const agyDelete = (id: string) =>
  call<Record<string, never>>("DELETE", `/v1/agy/sessions/${enc(id)}`, undefined, CONTROL_TIMEOUT_MS);

export const agyChat = (sessionId: string, prompt: string) =>
  call<{ ok: boolean; text: string }>(
    "POST", "/v1/agy/chat", { session_id: sessionId, command: "groot", prompt }, CHAT_TIMEOUT_MS,
  );

// ---------------------------------------------------------------------------
// Cookie helpers. Hand-rolled rather than `next/headers` so the chat route can
// keep returning plain `Response` objects and attach a `Set-Cookie` to any of them.
// ---------------------------------------------------------------------------

/** The session id from the request's cookie, or null. */
export function readAgyCookie(request: Request): string | null {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === AGY_COOKIE) {
      const value = decodeURIComponent(rest.join("="));
      return value && value.length <= 256 ? value : null;
    }
  }
  return null;
}

/**
 * `Set-Cookie` for the session. `Secure` is dropped on plain-http localhost only,
 * since browsers refuse a Secure cookie there and dev sign-in would never stick.
 */
export function agyCookie(sessionId: string, maxAgeSeconds: number): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  const maxAge = Math.max(0, Math.min(AGY_TTL_SECONDS, Math.floor(maxAgeSeconds)));
  return `${AGY_COOKIE}=${enc(sessionId)}; Path=/api/groot; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

/** `Set-Cookie` that deletes the session cookie. */
export function clearAgyCookie(): string {
  return agyCookie("", 0);
}

/** Seconds from now until an ISO timestamp, clamped to the upstream TTL. */
export function secondsUntil(iso: string | undefined): number {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return AGY_TTL_SECONDS;
  return Math.max(0, Math.min(AGY_TTL_SECONDS, Math.floor((t - Date.now()) / 1000)));
}

// ---------------------------------------------------------------------------
// Rate limit for the sign-in routes: per IP, 10/minute, shared across all four.
// Its own map for the same reason as `/api/groot` and `/api/contact`: limits
// that share a constant drift together. In-memory, a speed bump, not a boundary.
// ---------------------------------------------------------------------------

const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 10;
const hits = new Map<string, number[]>();

export function agyRateLimited(request: Request): boolean {
  const forwarded = request.headers.get("x-forwarded-for");
  const ip = forwarded
    ? forwarded.split(",")[0]!.trim()
    : request.headers.get("x-nf-client-connection-ip") ?? "unknown";
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) {
    for (const [key, times] of hits) {
      if (times.every((t) => now - t >= WINDOW_MS)) hits.delete(key);
    }
  }
  return recent.length > MAX_PER_WINDOW;
}

/** JSON response with optional `Set-Cookie`. */
export function agyJson(body: unknown, status = 200, setCookie?: string): Response {
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (setCookie) headers.append("Set-Cookie", setCookie);
  return Response.json(body, { status, headers });
}
