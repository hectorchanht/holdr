"use client";

import { useEffect, type ReactNode } from "react";

/**
 * Holdr is dark-only: broker.tsx / questrade.tsx / exchanges.tsx were built
 * with dark-only classes (light mode renders dark slabs on a white page),
 * and dark is the de-facto design target. The provider pins the `dark` class.
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    document.documentElement.classList.add("dark");
    try {
      window.localStorage.removeItem("holdr.theme");
    } catch {
      /* ignore */
    }
  }, []);

  return <>{children}</>;
}
