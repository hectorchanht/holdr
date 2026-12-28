"use client";

import {
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import {
  autoUpdate,
  flip,
  offset,
  shift,
  useFloating,
  type OffsetOptions,
  type Placement,
} from "@floating-ui/react";

/**
 * The one place a popup is positioned (Dawn canon conv-696: Floating UI in
 * every app). Next to its reference, on the other side when there is no room,
 * and pushed back inside the view. `within` also keeps it inside an element.
 */
export function useFloatPopup({
  placement,
  distance,
  padding = 0,
  within,
}: {
  placement: Placement;
  distance: OffsetOptions;
  padding?: number;
  within?: RefObject<Element | null>;
}) {
  // Read at positioning time: the element is not mounted on first render.
  const limits = () => ({ padding, boundary: within?.current ?? undefined });
  return useFloating({
    placement,
    strategy: "fixed",
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(distance),
      flip(() => ({ ...limits(), crossAxis: false })),
      // Inside an element both axes are held: a popup too wide for either side
      // of the pointer may cover it. Under a button it must not.
      shift(() => ({ ...limits(), crossAxis: within !== undefined })),
    ],
  });
}

export interface ChartTipHandle {
  /** Show the tooltip at a point in the chart's own coordinates. */
  showAt: (point: { x: number; y: number }) => void;
  hide: () => void;
}

/**
 * Tooltip that follows the crosshair of a canvas chart. Its reference is a
 * virtual element, a zero-size box at the pointer. The children stay mounted
 * while hidden, so a chart can write into them before it calls `showAt`.
 */
export function ChartTip({
  ref,
  hostRef,
  children,
}: {
  ref: Ref<ChartTipHandle>;
  /** The chart's box; the tooltip stays inside it. */
  hostRef: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const point = useRef({ x: 0, y: 0 });
  const { refs, floatingStyles, update } = useFloatPopup({
    placement: "right-end",
    distance: { mainAxis: 12, crossAxis: -12 },
    within: hostRef,
  });

  const showAt = useCallback(
    (at: { x: number; y: number }) => {
      point.current = at;
      const host = hostRef.current;
      if (host === null) return;
      // One reference for the chart's life; it reads the latest point.
      if (refs.reference.current === null) {
        refs.setPositionReference({
          contextElement: host,
          getBoundingClientRect: () => {
            const box = host.getBoundingClientRect();
            return new DOMRect(
              box.x + point.current.x,
              box.y + point.current.y,
              0,
              0,
            );
          },
        });
      }
      setOpen(true);
      update();
    },
    [hostRef, refs, update],
  );
  useImperativeHandle(ref, () => ({ showAt, hide: () => setOpen(false) }), [
    showAt,
  ]);
  // It has no size until it is displayed: measure again before the paint.
  useLayoutEffect(() => {
    if (open) update();
  }, [open, update]);

  return (
    <div
      ref={refs.setFloating}
      style={floatingStyles}
      className={`pointer-events-none z-10 rounded-lg border border-zinc-700 bg-zinc-900/95 px-2.5 py-1.5 shadow-xl ${open ? "" : "hidden"}`}
    >
      {children}
    </div>
  );
}
