import { useCallback, useRef } from "react";

/** A ref for a bar: keeps its height in a CSS variable for as long as it is on the page. */
export function useHeightVariable(name: string) {
  const observer = useRef<ResizeObserver | null>(null);
  return useCallback((element: HTMLElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    const root = document.documentElement.style;
    if (!element) {
      root.removeProperty(name);
      return;
    }
    const sync = () => root.setProperty(name, `${element.offsetHeight}px`);
    sync();
    if (typeof ResizeObserver === "undefined") return;
    observer.current = new ResizeObserver(sync);
    observer.current.observe(element);
  }, [name]);
}
