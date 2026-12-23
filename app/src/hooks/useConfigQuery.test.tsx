import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { useConfigQuery } from "./useConfigQuery";

type Config = { videos: boolean; days: number };

async function open(load: () => Promise<Config>, save: (updates: Partial<Config>) => Promise<unknown>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}><FluentProvider theme={webLightTheme}>{children}</FluentProvider></QueryClientProvider>
  );
  const { result } = renderHook(() => useConfigQuery<Config>({ queryKey: ["config"], load, save, errorTitle: "No" }), { wrapper });
  await waitFor(() => expect(result.current.data).toBeDefined());
  return result;
}

it("takes a refused change back, also when the server cannot be read", async () => {
  const load = vi.fn<[], Promise<Config>>().mockResolvedValueOnce({ videos: true, days: 7 }).mockRejectedValue(new Error("offline"));
  const result = await open(load, async () => { throw new Error("offline"); });
  await act(async () => { expect(await result.current.update({ videos: false })).toBe(false); });
  await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  expect(result.current.data).toEqual({ videos: true, days: 7 });
});

it("keeps a saved change when an earlier read answers late", async () => {
  let answer: (config: Config) => void = () => {};
  const load = vi.fn<[], Promise<Config>>().mockResolvedValueOnce({ videos: true, days: 7 })
    .mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
  const result = await open(load, async () => undefined);
  await act(async () => {
    void result.current.refetch();
    await result.current.update({ videos: false });
    answer({ videos: true, days: 7 });
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  });
  expect(result.current.data?.videos).toBe(false);
});

it("keeps the newer change when an older save is refused late", async () => {
  let refuse: (error: Error) => void = () => {};
  const load = vi.fn<[], Promise<Config>>().mockResolvedValueOnce({ videos: true, days: 7 }).mockRejectedValue(new Error("offline"));
  const result = await open(load, ({ days }) => (days === 14 ? new Promise((_, reject) => { refuse = reject; }) : Promise.resolve()));
  await act(async () => {
    const older = result.current.update({ days: 14 });
    await result.current.update({ days: 30 });
    refuse(new Error("offline"));
    await older;
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  });
  expect(result.current.data?.days).toBe(30);
});
