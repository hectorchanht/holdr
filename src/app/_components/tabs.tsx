import { Tab, TabList } from "@astryxdesign/core";

const SIZES = {
  sm: "px-2.5 py-1.5 text-xs uppercase",
  md: "px-3 py-2 text-sm sm:flex-1",
};

/**
 * The one tab strip: the kit TabList (one Tab stop, arrow keys, scrolls when
 * narrow) in the app's filled look. Each tab names the element it shows: give
 * that element the tab's `panelId` and role="tabpanel".
 */
export function Tabs<T extends string>({
  label,
  value,
  onChange,
  tabs,
  size = "md",
  className = "",
}: {
  label: string;
  value: T;
  onChange: (value: T) => void;
  tabs: readonly { id: T; label: string; panelId: string }[];
  size?: keyof typeof SIZES;
  className?: string;
}) {
  return (
    <TabList
      role="tablist"
      aria-label={label}
      value={value}
      onChange={(v) => onChange(v as T)}
      className={`astryx-scope holdr-tabs overflow-hidden rounded-lg border border-zinc-300 dark:border-zinc-700 ${className}`}
    >
      {tabs.map((t) => (
        <Tab
          key={t.id}
          value={t.id}
          label={t.label}
          panelId={t.panelId}
          className={`whitespace-nowrap rounded-none font-semibold transition focus-visible:-outline-offset-2 ${SIZES[size]} ${
            t.id === value
              ? "bg-zinc-600 text-white"
              : "bg-zinc-200 text-zinc-600 hover:bg-zinc-700 dark:bg-zinc-800 dark:text-zinc-400"
          }`}
        />
      ))}
    </TabList>
  );
}
