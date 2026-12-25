import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useDebouncedQueryInvalidation } from "./useDebouncedQueryInvalidation";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("shows an answer while changes come in faster than the server can answer", async () => {
  const client = new QueryClient();
  let asked = 0;
  const { result } = renderHook(() => {
    useDebouncedQueryInvalidation({ queryKeys: [["feed"]], windowEvents: ["changed"], debounceMs: 100 });
    return useQuery({
      queryKey: ["feed"],
      queryFn: () => new Promise<number>((resolve) => { asked += 1; const answer = asked; setTimeout(() => resolve(answer), 3000); }),
    });
  }, { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });

  const changeEverySecond = async (seconds: number) => {
    for (let second = 0; second < seconds; second += 1) {
      window.dispatchEvent(new Event("changed"));
      await act(() => vi.advanceTimersByTimeAsync(1000));
    }
  };
  await changeEverySecond(4);
  expect(result.current.data).toBe(1);
  await changeEverySecond(8);
  expect(result.current.data).toBeGreaterThan(1);
  expect(asked).toBeLessThanOrEqual(5);
});
