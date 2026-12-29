"use client";

import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { useSession } from "next-auth/react";

import { RowSkeleton } from "~/app/_components/ui";
import { api } from "~/trpc/react";

const card =
  "rounded-xl border border-zinc-200 bg-white/60 p-4 dark:border-zinc-800 dark:bg-zinc-900/60 sm:p-5";

/** Shows its children to a signed-in user, and a way to sign in to anyone else. */
export function SignedIn({
  icon: Icon,
  why,
  action,
  children,
}: {
  icon: LucideIcon;
  /** What signing in gives here, in one sentence. */
  why: string;
  /** The link's own words, e.g. "Sign in to set alerts". */
  action: string;
  children: ReactNode;
}) {
  const { status } = useSession();
  if (status === "authenticated") return children;
  if (status === "loading") {
    return (
      <div className={card}>
        <RowSkeleton rows={2} />
      </div>
    );
  }
  return (
    <div className={card}>
      <p className="text-sm text-zinc-600 dark:text-zinc-400">
        <Icon size={15} className="mr-1.5 inline text-zinc-400" />
        {why}
      </p>
      <a
        href="/login"
        className="mt-3 inline-block rounded-lg border border-zinc-200 bg-white px-4 py-2 text-sm font-semibold text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
      >
        {action}
      </a>
    </div>
  );
}

/** The signed-in user's own trades, newest first. A visitor has none, so nothing is asked for. */
export function useTrades(limit: number) {
  const { status } = useSession();
  return api.portfolio.transactions.useQuery(
    { limit },
    { enabled: status === "authenticated", staleTime: 60_000 },
  );
}
