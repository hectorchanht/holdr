"use client";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { FOOTER, HEADER, STYLE } from "./dawn-chrome-regions";

// The shared Dawn chrome, rendered verbatim (pattern: clipbin). React only fills
// the `data-dawn-slot` placeholders, after hydration; the SSR HTML carries the
// regions exactly as the component generated them.
// The __html objects are module constants on purpose: React 19 re-assigns
// innerHTML whenever the dangerouslySetInnerHTML object changes identity, which
// on every parent re-render would wipe the portal filled into the slot.
const STYLE_HTML = { __html: STYLE };
const HEADER_HTML = { __html: HEADER };
const FOOTER_HTML = { __html: FOOTER };
export function DawnStyle() {
  return <div hidden dangerouslySetInnerHTML={STYLE_HTML} />;
}

export function DawnHeader({ actions }: { actions: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [slot, setSlot] = useState<Element | null>(null);
  useLayoutEffect(() => {
    const el = ref.current?.querySelector('[data-dawn-slot="actions"]');
    // No silent breakage: a slot renamed in dawn-chrome.json must fail loudly.
    if (!el) throw new Error('dawn-chrome: slot "actions" missing from the shared header');
    setSlot(el);
  }, []);
  return (
    <>
      <div ref={ref} style={{ display: "contents" }} dangerouslySetInnerHTML={HEADER_HTML} />
      {slot && createPortal(actions, slot)}
    </>
  );
}

export function DawnFooter() {
  return <div style={{ display: "contents" }} dangerouslySetInnerHTML={FOOTER_HTML} />;
}
