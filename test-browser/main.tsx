/** Test-only: the real dashboard for a signed-in user, for app-in-chrome.ts. */
import "~/styles/globals.css";
import "~/styles/astryx.css";

import { SessionProvider } from "next-auth/react";
import { createRoot } from "react-dom/client";

import { Dashboard } from "~/app/_components/dashboard";
import { ThemeProvider } from "~/app/_components/theme";
import { TRPCReactProvider } from "~/trpc/react";

const session = { user: { id: "u1", email: "u1@example.com" }, expires: "2099-01-01" };

createRoot(document.getElementById("root")!).render(
  <SessionProvider session={session} refetchOnWindowFocus={false}>
    <TRPCReactProvider>
      <ThemeProvider>
        <main className="min-h-screen bg-white text-zinc-900 antialiased dark:bg-zinc-950 dark:text-zinc-100">
          <Dashboard />
        </main>
      </ThemeProvider>
    </TRPCReactProvider>
  </SessionProvider>,
);
