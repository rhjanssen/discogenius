import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@/services/api";
import { useDebouncedQueryInvalidation } from "./useDebouncedQueryInvalidation";

let serverSends: (type: string, data: unknown) => void;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(api, "createGlobalEventStream").mockImplementation((onEvent) => {
    serverSends = onEvent;
    return { close: () => undefined, readyState: 1 } as EventSource;
  });
});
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

it("gives a slow server rest between changes of the library, but answers a click at once", async () => {
  const client = new QueryClient();
  let asked = 0;
  renderHook(() => {
    useDebouncedQueryInvalidation({ queryKeys: [["slow"]], globalEvents: ["changed"], windowEvents: ["clicked"], debounceMs: 100 });
    return useQuery({
      queryKey: ["slow"],
      queryFn: () => new Promise<number>((resolve) => { asked += 1; setTimeout(() => resolve(asked), 2000); }),
    });
  }, { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
  const changeEverySecond = async (seconds: number) => {
    for (let second = 0; second < seconds; second += 1) {
      act(() => serverSends("changed", second));
      await act(() => vi.advanceTimersByTimeAsync(1000));
    }
  };

  await changeEverySecond(6);
  expect(asked).toBe(2);
  await changeEverySecond(15);
  expect(asked).toBe(2);
  window.dispatchEvent(new Event("clicked"));
  act(() => serverSends("changed", "the same change"));
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(asked).toBe(3);

  await act(() => vi.advanceTimersByTimeAsync(2000));
  await changeEverySecond(25);
  expect(asked).toBe(4);
});
