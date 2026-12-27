import type { ButtonHTMLAttributes } from "react";
import { Info } from "lucide-react";

// The one place this app paints its own buttons; everything else is an Astryx Button.

const PILL = {
  base: "rounded-full border px-3 py-1 text-xs font-medium transition",
  off: "border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-zinc-500 hover:border-zinc-600",
};

/** "Pick one of these". */
const TONES = {
  emerald: {
    base: "rounded-lg border px-3 py-1.5 text-sm font-medium transition",
    on: "border-emerald-600 bg-emerald-950/50 text-emerald-300",
    off: "border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-zinc-600 dark:text-zinc-400 hover:border-zinc-600",
  },
  violet: { ...PILL, on: "border-violet-600 bg-violet-950/50 text-violet-300" },
  sky: { ...PILL, on: "border-sky-600 bg-sky-950/50 text-sky-300" },
  red: {
    base: "rounded-lg border p-2.5 text-left text-xs",
    on: "border-red-500/60 bg-red-500/10 text-zinc-100",
    off: "border-zinc-700 text-zinc-400 hover:border-zinc-500",
  },
} as const;

type BareProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "type" | "className" | "aria-pressed"
>;

type ChoiceButtonProps = BareProps & { selected: boolean; tone: keyof typeof TONES };

export function ChoiceButton({ selected, tone, ...rest }: ChoiceButtonProps) {
  const look = TONES[tone];
  return (
    <button
      {...rest}
      type="button"
      aria-pressed={selected}
      className={`${look.base} ${selected ? look.on : look.off}`}
    />
  );
}

/** Legend chip under a chart: tap to show or hide that source. */
export function SourceChip({ shown, ...rest }: BareProps & { shown: boolean }) {
  return (
    <button
      {...rest}
      type="button"
      aria-pressed={shown}
      className={`flex min-h-[44px] items-center gap-2 rounded-full border px-3.5 text-sm font-semibold transition-opacity ${
        shown
          ? "border-zinc-600 bg-zinc-800 text-zinc-200"
          : "border-zinc-700 bg-zinc-800/40 text-zinc-500 opacity-50"
      }`}
    />
  );
}

/** The small (i) that opens an explanation. */
export function InfoButton(props: Omit<BareProps, "children" | "aria-label">) {
  return (
    <button
      {...props}
      type="button"
      aria-label="What is this?"
      className="ml-1.5 inline-flex h-4 w-4 items-center justify-center rounded-full border border-zinc-600 align-middle text-zinc-600 dark:text-zinc-400 hover:border-zinc-300 hover:text-zinc-800 dark:text-zinc-200"
    >
      <Info size={10} strokeWidth={2.5} />
    </button>
  );
}

/** The round action that floats over the page's bottom-right corner. */
export function FloatingButton(props: BareProps) {
  return (
    <button
      {...props}
      type="button"
      className="fixed bottom-5 right-5 z-40 rounded-full bg-emerald-600 p-4 text-white shadow-2xl transition hover:bg-emerald-500 active:scale-95"
    />
  );
}
