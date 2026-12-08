"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * Visitor sign-in for the chat widget: "Sign in with Google" via the groot
 * API's agy sessions, or "Skip" to chat as a guest on the site's Gemini key.
 *
 * Every call goes to `/api/groot/agy/*`. The upstream session id lives in an
 * httpOnly cookie, so this hook never sees it; it only learns
 * `{ authenticated, expires_at }`.
 *
 * The guest choice is remembered in `sessionStorage` (per tab, until it closes).
 * Storage can throw in private mode, so every access is wrapped; a failure just
 * means the prompt shows again.
 */

const GUEST_KEY = "groot.agy.guest";

export type AgyPhase =
  | "idle" // signed out, prompt visible
  | "starting" // POST /login in flight
  | "awaiting_code" // Google tab opened, waiting for the pasted code
  | "verifying" // POST /complete in flight
  | "signed_in"
  | "guest"
  | "unavailable"; // sign-in not offered on this deployment

export type AgyError = "wrong_code" | "expired" | "failed" | null;

function readGuest(): boolean {
  try {
    return window.sessionStorage.getItem(GUEST_KEY) === "1";
  } catch {
    return false;
  }
}

function writeGuest(value: boolean): void {
  try {
    if (value) window.sessionStorage.setItem(GUEST_KEY, "1");
    else window.sessionStorage.removeItem(GUEST_KEY);
  } catch {
    /* storage unavailable: the choice lasts until reload */
  }
}

export function useAgySession() {
  const [phase, setPhase] = useState<AgyPhase>("idle");
  const [error, setError] = useState<AgyError>(null);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // Initial state: a remembered guest choice, else ask the server.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/groot/agy/status", { cache: "no-store" })
      .then((r) => r.json())
      .then((data: { ok?: boolean; available?: boolean; authenticated?: boolean; expires_at?: string | null }) => {
        if (cancelled || data.ok !== true) return;
        if (data.available === false) {
          setPhase("unavailable");
          return;
        }
        if (readGuest()) {
          setPhase("guest");
          return;
        }
        if (data.authenticated && data.expires_at) {
          setExpiresAt(Date.parse(data.expires_at));
          setPhase("signed_in");
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Minute ticker for "12m left", and auto sign-out at expiry.
  useEffect(() => {
    if (phase !== "signed_in") return;
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [phase]);
  useEffect(() => {
    if (phase === "signed_in" && expiresAt && now >= expiresAt) {
      setPhase("idle");
      setExpiresAt(null);
    }
  }, [phase, expiresAt, now]);

  const signIn = useCallback(async () => {
    setError(null);
    writeGuest(false);
    setPhase("starting");
    // Opened synchronously inside the click so popup blockers allow it, then
    // pointed at the login URL once the server returns one.
    const tab = window.open("about:blank", "_blank");
    try {
      const response = await fetch("/api/groot/agy/login", { method: "POST" });
      const data = (await response.json()) as { ok?: boolean; login_url?: string };
      if (data.ok !== true || !data.login_url) throw new Error("login");
      if (tab) {
        // Severed before navigating, the same effect as "noopener".
        tab.opener = null;
        tab.location.href = data.login_url;
      } else {
        window.open(data.login_url, "_blank", "noopener");
      }
      setPhase("awaiting_code");
    } catch {
      tab?.close();
      setError("failed");
      setPhase("idle");
    }
  }, []);

  const submitCode = useCallback(async (code: string) => {
    const trimmed = code.trim();
    if (!trimmed) return;
    setError(null);
    setPhase("verifying");
    try {
      const response = await fetch("/api/groot/agy/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: trimmed }),
      });
      const data = (await response.json()) as { ok?: boolean; error?: string; expires_at?: string };
      if (data.ok === true) {
        setExpiresAt(data.expires_at ? Date.parse(data.expires_at) : Date.now() + 15 * 60_000);
        setNow(Date.now());
        setPhase("signed_in");
        return;
      }
      if (data.error === "invalid_code") {
        setError("wrong_code");
        setPhase("awaiting_code");
      } else if (data.error === "session_expired") {
        setError("expired");
        setPhase("idle");
      } else {
        setError("failed");
        setPhase("awaiting_code");
      }
    } catch {
      setError("failed");
      setPhase("awaiting_code");
    }
  }, []);

  const logOut = useCallback(async () => {
    setPhase("idle");
    setExpiresAt(null);
    try {
      await fetch("/api/groot/agy/logout", { method: "POST" });
    } catch {
      /* cookie expires on its own */
    }
  }, []);

  const skip = useCallback(() => {
    writeGuest(true);
    setError(null);
    setPhase("guest");
  }, []);

  /** Called when a chat reply reports `login_required` or `signed_out`. */
  const markSignedOut = useCallback(() => {
    setPhase((p) => (p === "signed_in" ? "idle" : p));
    setExpiresAt(null);
  }, []);

  const minutesLeft =
    phase === "signed_in" && expiresAt ? Math.max(0, Math.ceil((expiresAt - now) / 60_000)) : null;

  return { phase, error, minutesLeft, signIn, submitCode, logOut, skip, markSignedOut };
}

export type AgySession = ReturnType<typeof useAgySession>;
