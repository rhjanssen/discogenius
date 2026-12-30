import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueueStatusProvider } from "@/providers/QueueStatusProvider";
import { api } from "@/services/api";
import { ACTIVITY_REFRESH_EVENT } from "@/utils/appEvents";

vi.mock("@/hooks/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

let sendEvent: (type: string, data: unknown) => void = () => undefined;

beforeEach(() => {
  vi.useFakeTimers();
  const stream = { close: vi.fn(), readyState: 1 } as unknown as EventSource;
  vi.spyOn(api, "createDownloadProgressStream").mockReturnValue(stream);
  vi.spyOn(api, "createGlobalEventStream").mockImplementation((onEvent) => {
    sendEvent = onEvent;
    return stream;
  });
  vi.spyOn(api, "getQueueStatus").mockResolvedValue({ isPaused: false } as Awaited<ReturnType<typeof api.getQueueStatus>>);
});

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("asks for the queue totals every two seconds at most while a job reports its progress, and leaves the lists alone", async () => {
  const listsTold = vi.fn();
  window.addEventListener(ACTIVITY_REFRESH_EVENT, listsTold);
  const client = new QueryClient();
  const readQueue = vi.fn().mockResolvedValue([]);
  await client.prefetchQuery({ queryKey: ["queue"], queryFn: readQueue });
  render(<QueryClientProvider client={client}><QueueStatusProvider>{null}</QueueStatusProvider></QueryClientProvider>);
  await act(() => vi.advanceTimersByTimeAsync(0));
  vi.mocked(api.getQueueStatus).mockClear();

  for (let tick = 0; tick < 50; tick += 1) {
    await act(async () => {
      sendEvent("command.updated", { type: "ImportDownload", status: "started" });
      await vi.advanceTimersByTimeAsync(200);
    });
  }

  expect(vi.mocked(api.getQueueStatus).mock.calls.length).toBeGreaterThanOrEqual(4);
  expect(vi.mocked(api.getQueueStatus).mock.calls.length).toBeLessThanOrEqual(5);
  expect(listsTold).not.toHaveBeenCalled();
  expect(client.getQueryState(["queue"])?.isInvalidated).toBe(false);
  window.removeEventListener(ACTIVITY_REFRESH_EVENT, listsTold);
});
