import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { useWindowVirtualizer } from "@tanstack/react-virtual";

export interface WindowListVirtualizerOptions {
  /** The element that holds the windowed rows; its page offset is the scroll margin. */
  listRef: RefObject<HTMLElement | null>;
  count: number;
  estimateSize: number;
  enabled: boolean;
  overscan?: number;
}

/**
 * Windows a page-scrolled list: only rows near the viewport mount, and the
 * rows above and below are replaced by padding so scroll height is unchanged.
 */
export function useWindowListVirtualizer({
  listRef,
  count,
  estimateSize,
  enabled,
  overscan = 6,
}: WindowListVirtualizerOptions) {
  const [scrollMargin, setScrollMargin] = useState(0);

  // Content above the list (toolbar, selection bar) can change height on any
  // render, so re-read the list's page offset after every commit.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- runs on every commit by design; the guard stops the update loop.
  useLayoutEffect(() => {
    const element = listRef.current;
    if (!enabled || !element) return;
    const offset = element.getBoundingClientRect().top + window.scrollY;
    if (Math.abs(offset - scrollMargin) > 0.5) {
      setScrollMargin(offset);
    }
  });

  const virtualizer = useWindowVirtualizer({
    count,
    estimateSize: () => estimateSize,
    overscan,
    scrollMargin,
    enabled,
  });

  useEffect(() => {
    virtualizer.measure();
  }, [estimateSize, virtualizer]);

  const virtualItems = enabled ? virtualizer.getVirtualItems() : [];
  const first = virtualItems[0];
  const last = virtualItems[virtualItems.length - 1];
  const paddingTop = first ? Math.max(0, first.start - scrollMargin) : 0;
  const paddingBottom = last ? Math.max(0, virtualizer.getTotalSize() - (last.end - scrollMargin)) : 0;

  return { virtualizer, virtualItems, paddingTop, paddingBottom };
}
