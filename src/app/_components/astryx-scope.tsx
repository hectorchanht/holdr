import type { ReactNode } from "react";

/**
 * The one Astryx scope wrapper for Holdr (fleet optimization wave,
 * step 8). Wrap ONLY control subtrees — a form's fields/buttons, a
 * toolbar cluster, a lone CTA — never whole panels or typography: the
 * Dawn theme's reset layer restyles h1–h6/p/small/code/hr inside a
 * scope. Mode + brand mapping live in src/styles/astryx-scope.css.
 */
export function AstryxScope({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-astryx-theme="dawn"
      className={className ? `astryx-scope ${className}` : "astryx-scope"}
    >
      {children}
    </div>
  );
}
