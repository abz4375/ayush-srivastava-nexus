/**
 * Keeps the self-hosted groot API awake.
 *
 * groot runs on Render's free plan, which puts a web service to sleep after 15
 * minutes without traffic, and the first request after that waits roughly a
 * minute for a cold start. The chat ladder in `lib/groot/llm.ts` gives the groot
 * rung only 12 seconds, so a sleeping server means every visitor after a quiet
 * spell is silently answered by the Gemini fallback instead.
 *
 * A request every 14 minutes keeps the instance warm around the clock. That is
 * ~744 instance-hours a month, inside the free plan's 750, so it only fits while
 * groot is the one free service on that Render account.
 *
 * It hits `/readyz` rather than `/healthz` so the log also says whether groot is
 * actually usable. Any HTTP answer counts as success for the keep-alive itself:
 * `/readyz` returns 503 while agy is logged out, and the server is still awake.
 * Only a network failure or timeout is reported as an error.
 *
 * Netlify runs scheduled functions on published production deploys only.
 */

export default async (): Promise<Response> => {
  const base = process.env.GROOT_API_URL?.trim();
  if (!base) {
    console.warn("[keep-groot-warm] GROOT_API_URL is not set; nothing to ping");
    return new Response(null, { status: 204 });
  }

  const url = `${base.replace(/\/+$/, "")}/readyz`;
  const startedAt = Date.now();
  try {
    // Generous timeout: the ping that lands on a sleeping instance pays the
    // whole cold start, and that is exactly the one that must not be cut off.
    const res = await fetch(url, { signal: AbortSignal.timeout(90_000) });
    const body = (await res.json().catch(() => null)) as { ready?: boolean } | null;
    console.log(
      `[keep-groot-warm] ${res.status} ready=${body?.ready ?? "unknown"} in ${Date.now() - startedAt}ms`,
    );
  } catch (error) {
    console.error(
      `[keep-groot-warm] no response after ${Date.now() - startedAt}ms: ${(error as Error).name}`,
    );
  }
  return new Response(null, { status: 204 });
};

export const config = {
  schedule: "*/14 * * * *",
};
