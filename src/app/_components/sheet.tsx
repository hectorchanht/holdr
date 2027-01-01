import type { ReactNode } from "react";
import { Dialog } from "@astryxdesign/core";

/**
 * The one modal: a sheet on the bottom edge of a phone, centred from 640px
 * (.holdr-sheet in src/styles/astryx-scope.css). The kit Dialog brings the
 * behaviour: focus stays inside and returns to the opener, Escape and a tap
 * outside close it. Mount it to open it.
 *
 * `docked` keeps it on the bottom edge at every width.
 */
export function Sheet({
  label,
  onClose,
  docked = false,
  children,
}: {
  label: string;
  onClose: () => void;
  docked?: boolean;
  children: ReactNode;
}) {
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      aria-label={label}
      padding={0}
      width="100%"
      maxHeight="88dvh"
      className={`astryx-scope holdr-sheet ${docked ? "holdr-sheet-docked" : ""}`}
    >
      <div className={`min-h-0 overflow-y-auto p-4 ${docked ? "pb-8" : ""}`}>{children}</div>
    </Dialog>
  );
}
