import { makeStyles } from "@fluentui/react-components";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useLayoutEffect, useRef, useState, type ReactElement, type RefCallback } from "react";

import { useGridStyles } from "@/components/cards/cardStyles";
import { useWindowListVirtualizer } from "@/hooks/useWindowListVirtualizer";

const ESTIMATED_CARD_SIZE = 260;

const useStyles = makeStyles({
  gridSpacer: { gridColumn: "1 / -1" },
  carouselSpacer: { scrollSnapAlign: "none" },
});

interface CardCollectionProps<Item> {
  items: readonly Item[];
  /** Returns a keyed card. Called only for cards near the visible part. */
  renderCard: (item: Item) => ReactElement;
}

/** Column count, card size and gap as the responsive card styles lay them out. */
function useCardLayout(node: HTMLElement | null) {
  const [layout, setLayout] = useState({ columns: 1, width: ESTIMATED_CARD_SIZE, height: ESTIMATED_CARD_SIZE, rowGap: 0, columnGap: 0 });
  useLayoutEffect(() => {
    if (!node) return;
    const update = () => {
      const style = window.getComputedStyle(node);
      const card = node.querySelector<HTMLElement>(":scope > :not([aria-hidden])")?.getBoundingClientRect();
      const next = {
        columns: Math.max(1, style.gridTemplateColumns.split(" ").filter(Boolean).length),
        width: card?.width || ESTIMATED_CARD_SIZE,
        height: card?.height || ESTIMATED_CARD_SIZE,
        rowGap: Number.parseFloat(style.rowGap) || 0,
        columnGap: Number.parseFloat(style.columnGap) || 0,
      };
      setLayout((current) => (
        (Object.keys(next) as Array<keyof typeof next>).every((key) => Math.abs(current[key] - next[key]) < 0.5) ? current : next
      ));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  return layout;
}

/** A page-scrolled grid that mounts only the rows near the viewport. */
export function CardGrid<Item>({ items, renderCard }: CardCollectionProps<Item>) {
  const styles = useStyles();
  const gridStyles = useGridStyles();
  const gridRef = useRef<HTMLDivElement | null>(null);
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const attach = useCallback((next: HTMLDivElement | null) => {
    gridRef.current = next;
    setNode(next);
  }, []);
  const { columns, height, rowGap } = useCardLayout(node);
  const { virtualItems, paddingTop, paddingBottom } = useWindowListVirtualizer({
    listRef: gridRef,
    count: Math.ceil(items.length / columns),
    estimateSize: height + rowGap,
    enabled: true,
    overscan: 2,
  });
  const first = (virtualItems[0]?.index ?? 0) * columns;
  const last = ((virtualItems[virtualItems.length - 1]?.index ?? -1) + 1) * columns;

  return (
    <div className={gridStyles.grid} ref={attach}>
      {paddingTop > 0 ? <div aria-hidden className={styles.gridSpacer} style={{ height: paddingTop - rowGap }} /> : null}
      {items.slice(first, last).map(renderCard)}
      {paddingBottom > 0 ? <div aria-hidden className={styles.gridSpacer} style={{ height: paddingBottom - rowGap }} /> : null}
    </div>
  );
}

/** One horizontal row that mounts only the cards near its visible part. */
export function CardCarousel<Item>({ items, renderCard, carouselRef }: CardCollectionProps<Item> & {
  carouselRef?: RefCallback<HTMLDivElement>;
}) {
  const styles = useStyles();
  const gridStyles = useGridStyles();
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const attach = useCallback((next: HTMLDivElement | null) => {
    setNode(next);
    carouselRef?.(next);
  }, [carouselRef]);
  const { width, columnGap } = useCardLayout(node);
  const virtualizer = useVirtualizer({
    horizontal: true,
    count: items.length,
    getScrollElement: () => node,
    estimateSize: () => width,
    gap: columnGap,
    overscan: 8,
  });
  useLayoutEffect(() => { virtualizer.measure(); }, [width, columnGap, virtualizer]);
  const virtualItems = virtualizer.getVirtualItems();
  const first = virtualItems[0];
  const last = virtualItems[virtualItems.length - 1];
  const before = first ? first.start - columnGap : 0;
  const after = last ? virtualizer.getTotalSize() - last.end - columnGap : 0;

  return (
    <div className={gridStyles.carousel} ref={attach}>
      {before > 0 ? <div aria-hidden className={styles.carouselSpacer} style={{ width: before }} /> : null}
      {items.slice(first?.index ?? 0, (last?.index ?? -1) + 1).map(renderCard)}
      {after > 0 ? <div aria-hidden className={styles.carouselSpacer} style={{ width: after }} /> : null}
    </div>
  );
}
