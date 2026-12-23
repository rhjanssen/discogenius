import type { MouseEvent } from "react";
import { useNavigate } from "react-router-dom";

/** Click handler for a real link that navigates in the app, and leaves "open in a new tab" to the browser. */
export function useNavigateTo(onNavigate?: () => void) {
  const navigate = useNavigate();
  return (path: string) => (event: MouseEvent<HTMLElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    navigate(path);
    onNavigate?.();
  };
}
