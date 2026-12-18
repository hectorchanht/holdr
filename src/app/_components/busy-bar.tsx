import type { ReactNode } from "react";

/**
 * Dawn T28 (Playbook §E "Slow buttons show a spinner"): a primary or
 * full-width button runs an indeterminate bar along its bottom edge while
 * its action is in flight. The button itself carries the spinner + busy
 * state (Astryx `isLoading`); this wrapper only adds the bar. Under
 * prefers-reduced-motion the bar stays, static (globals.css).
 */
export function BusyBar({
  busy,
  children,
  className,
}: {
  busy: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={className ? `relative ${className}` : "relative"}
      data-busy={busy ? "true" : undefined}
    >
      {children}
      {busy && (
        <span
          aria-hidden
          data-testid="busy-bar"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 overflow-hidden rounded-b-lg"
        >
          <span className="holdr-busy-bar block h-full w-2/5 bg-current opacity-70" />
        </span>
      )}
    </div>
  );
}
