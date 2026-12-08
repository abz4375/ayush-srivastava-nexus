"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { AgySession } from "@/hooks/useAgySession";

/**
 * The sign-in strip above the chat input.
 *
 * Everything matches the widget's terminal styling except the Google button,
 * which follows Google's sign-in branding rules: white fill, 1px #747775 border,
 * 4px radius, the official four-colour "G", Roboto (system fallback), 40px tall,
 * and the label exactly "Sign in with Google". Those rules are why it uses
 * inline styles instead of the theme: it must look the same in dark mode.
 *
 * Copy is deliberately short (user rule): "Skip", "Paste code", "Continue",
 * "Signed in · 12m left", "Log out", "Sign in".
 */

const ERROR_TEXT = {
  wrong_code: "Wrong code. Try again.",
  expired: "Code expired. Sign in again.",
  failed: "Something went wrong. Try again.",
} as const;

function GoogleG() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

function GoogleButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      style={{
        height: 40,
        padding: "0 12px",
        background: "#FFFFFF",
        border: "1px solid #747775",
        borderRadius: 4,
        color: "#1F1F1F",
        fontFamily: "Roboto, system-ui, -apple-system, 'Segoe UI', Arial, sans-serif",
        fontSize: 14,
        fontWeight: 500,
        display: "inline-flex",
        alignItems: "center",
        gap: 10,
        cursor: disabled ? "default" : "pointer",
        opacity: disabled ? 0.6 : 1,
        whiteSpace: "nowrap",
      }}
    >
      <GoogleG />
      <span>Sign in with Google</span>
    </button>
  );
}

export function AgySignIn({ session }: { session: AgySession }) {
  const [code, setCode] = useState("");
  const { phase, error } = session;

  if (phase === "unavailable") return null;

  // Guest: a small way back in, nothing else.
  if (phase === "guest") {
    return (
      <div className="flex justify-end border-t border-border px-3 py-1 text-[11px]">
        <button
          type="button"
          onClick={session.signIn}
          className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
        >
          Sign in
        </button>
      </div>
    );
  }

  if (phase === "signed_in") {
    return (
      <div className="flex items-center justify-between gap-2 border-t border-border px-3 py-1 text-[11px] text-muted-foreground">
        <span>Signed in · {session.minutesLeft ?? 0}m left</span>
        <button
          type="button"
          onClick={session.logOut}
          className="underline-offset-2 hover:text-foreground hover:underline"
        >
          Log out
        </button>
      </div>
    );
  }

  const errorLine = error ? (
    <p role="alert" className="text-[11px] text-destructive">
      {ERROR_TEXT[error]}
    </p>
  ) : null;

  if (phase === "awaiting_code" || phase === "verifying") {
    return (
      <form
        className="space-y-1.5 border-t border-border px-3 py-2"
        onSubmit={(event) => {
          event.preventDefault();
          void session.submitCode(code);
        }}
      >
        <div className="flex items-center gap-2">
          <Input
            value={code}
            onChange={(event) => setCode(event.target.value)}
            placeholder="Paste code"
            aria-label="Paste code"
            autoComplete="off"
            spellCheck={false}
            className="h-8 border-border bg-transparent font-mono text-xs"
          />
          <Button type="submit" size="sm" className="h-8" disabled={!code.trim() || phase === "verifying"}>
            Continue
          </Button>
        </div>
        {errorLine}
      </form>
    );
  }

  // idle / starting
  return (
    <div className="space-y-1.5 border-t border-border px-3 py-2">
      <div className="flex items-center gap-2">
        <GoogleButton onClick={session.signIn} disabled={phase === "starting"} />
        <Button type="button" variant="ghost" className="h-10 text-xs" onClick={session.skip}>
          Skip
        </Button>
      </div>
      <p className="text-[11px] text-muted-foreground">Uses your Google account. Auto sign-out in 15 min.</p>
      {errorLine}
    </div>
  );
}
