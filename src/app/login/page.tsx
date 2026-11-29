"use client";

import { useState } from "react";
import Link from "next/link";
import { signIn } from "next-auth/react";
import { Button, TextInput } from "@astryxdesign/core";

import { api } from "~/trpc/react";
import { AstryxScope } from "~/app/_components/astryx-scope";

/**
 * Magic-link sign-in. Optional: the whole app works without logging in.
 * Logging in lets you save your IBKR credentials to your account
 * (encrypted) instead of re-pasting them in every browser.
 */
export default function LoginPage() {
  const [email, setEmail] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "sent" | "error">(
    "idle",
  );
  const [errorMsg, setErrorMsg] = useState("");
  const [code, setCode] = useState("");
  const [codeState, setCodeState] = useState<
    "idle" | "checking" | "error"
  >("idle");
  const [codeMsg, setCodeMsg] = useState("");
  const emailQ = api.auth.emailConfigured.useQuery(undefined, {
    staleTime: 60_000,
    retry: false,
  });
  const configured = emailQ.data?.configured;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    // Outcome guard: Astryx's isDisabled is aria-only, so the gate the
    // native `disabled` attribute used to enforce lives here instead.
    if (state === "sending" || configured === false) return;
    const addr = email.trim();
    if (!/^\S+@\S+\.\S+$/.test(addr)) {
      setErrorMsg("Enter a valid email address.");
      setState("error");
      return;
    }
    setState("sending");
    setErrorMsg("");
    try {
      const res = await signIn("email", {
        email: addr,
        callbackUrl: "/",
        redirect: false,
      });
      if (!res || res.error || res.url?.includes("/error")) {
        setState("error");
        setErrorMsg(
          "Couldn't send the sign-in email. The server may not have email configured yet.",
        );
      } else {
        setState("sent");
      }
    } catch {
      setState("error");
      setErrorMsg("Couldn't send the sign-in email. Please try again.");
    }
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-white dark:bg-zinc-950 px-4 text-zinc-900 dark:text-zinc-100 antialiased">
      <div className="w-full max-w-sm rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white/60 dark:bg-zinc-900/60 p-6">
        <div className="flex items-center gap-3">
          <img
            src="/logo.webp"
            alt="Holdr logo"
            width={36}
            height={36}
            className="h-9 w-9 rounded-xl"
          />
          <h1 className="text-xl font-extrabold tracking-tight">Sign in</h1>
        </div>
        <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
          We&apos;ll email you a sign-in link and a 6-digit code — no
          password needed. Signing in is optional; it just lets you save
          your IBKR connection to your account.
        </p>

        {emailQ.isSuccess && !configured && (
          <p className="mt-3 rounded-lg border border-amber-900 bg-amber-950/40 p-3 text-sm text-amber-300">
            Email sign-in isn&apos;t set up on this server yet
            (RESEND_API_KEY missing).
          </p>
        )}

        {state === "sent" ? (
          <div className="mt-4 space-y-3">
            <p className="rounded-lg border border-emerald-900 bg-emerald-950/40 p-3 text-sm text-emerald-300">
              Check your inbox — we sent a sign-in link and a 6-digit code
              to <b>{email.trim()}</b>. Both expire in 15 minutes, and
              using either one uses up the other.
            </p>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                // Outcome guard (aria-only isDisabled — see submit()).
                if (codeState === "checking" || code.trim().length !== 6)
                  return;
                setCodeState("checking");
                setCodeMsg("");
                try {
                  const res = await fetch("/api/auth/verify-code", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                      email: email.trim(),
                      code: code.trim(),
                    }),
                  });
                  if (res.ok) {
                    window.location.assign("/");
                    return;
                  }
                  const data = (await res.json().catch(() => ({}))) as {
                    error?: string;
                  };
                  setCodeState("error");
                  setCodeMsg(
                    data.error ??
                      "That code didn't work — check it and try again.",
                  );
                } catch {
                  setCodeState("error");
                  setCodeMsg("That code didn't work — please try again.");
                }
              }}
              className="space-y-3"
            >
              <AstryxScope className="space-y-3">
                <TextInput
                  label="6-digit code from the email"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={code}
                  onChange={(v) => setCode(v.slice(0, 6))}
                  placeholder="123456"
                  width="100%"
                />
                <Button
                  type="submit"
                  variant="primary"
                  width="100%"
                  isDisabled={
                    codeState === "checking" || code.trim().length !== 6
                  }
                  label={
                    codeState === "checking" ? "Checking…" : "Sign in with code"
                  }
                />
              </AstryxScope>
              {codeState === "error" && codeMsg && (
                <p className="text-sm text-rose-400">{codeMsg}</p>
              )}
              <p className="text-xs leading-snug text-zinc-500">
                Added Holdr to your home screen? Open that app, request a
                code there, and type it in there — the code signs in the
                app you type it in; the email link only signs in your
                browser.
              </p>
            </form>
          </div>
        ) : (
          <form onSubmit={submit} className="mt-4 space-y-3">
            <AstryxScope className="space-y-3">
              <TextInput
                label="Email"
                type="email"
                value={email}
                onChange={(v) => setEmail(v)}
                placeholder="you@example.com"
                autoComplete="email"
                width="100%"
              />
              <Button
                type="submit"
                variant="primary"
                width="100%"
                isDisabled={state === "sending" || configured === false}
                label={
                  state === "sending" ? "Sending…" : "Email me a sign-in link"
                }
              />
            </AstryxScope>
            {state === "error" && errorMsg && (
              <p className="text-sm text-rose-400">{errorMsg}</p>
            )}
          </form>
        )}

        <p className="mt-4 text-center text-sm">
          <Link href="/" className="text-zinc-500 hover:text-zinc-700 dark:text-zinc-300">
            ← Back to the portfolio
          </Link>
        </p>
      </div>
    </main>
  );
}
