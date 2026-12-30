import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/services/api";
import { ProviderAuthNotice } from "./ProviderAuthNotice";

vi.mock("@/hooks/useGlobalEvents", () => ({ useGlobalEvents: () => null }));

type Provider = Awaited<ReturnType<typeof api.getProviderAuthHealth>>["providers"][number];
const provider = (id: string, values: Partial<Provider> = {}) => ({
  provider: id, status: "needs_reauth", banner: `Sign in to ${id} again`, held: 3, href: `/settings/streaming-providers?connect=${id}`, ...values,
}) as Provider;

function CurrentLocation() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

function renderNotice(providers: Provider[]) {
  vi.spyOn(api, "getProviderAuthHealth").mockResolvedValue({ providers } as Awaited<ReturnType<typeof api.getProviderAuthHealth>>);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <FluentProvider theme={webLightTheme}>
        <MemoryRouter>
          <ProviderAuthNotice />
          <Routes><Route path="*" element={<CurrentLocation />} /></Routes>
        </MemoryRouter>
      </FluentProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

describe("ProviderAuthNotice", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("names the service, says what is waiting, and opens its sign-in inside the app", async () => {
    renderNotice([provider("tidal")]);
    fireEvent.click(await screen.findByRole("button", { name: "Sign in to tidal again" }));
    expect(screen.getByText("3 albums are waiting for TIDAL to reconnect.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "Reconnect" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/settings/streaming-providers?connect=tidal");
  });

  it("puts several services behind one button", async () => {
    renderNotice([provider("tidal", { held: 1 }), provider("deezer", { held: 0 }), provider("apple-music", { status: "ok", banner: null })]);
    fireEvent.click(await screen.findByRole("button", { name: "2 services need a sign-in" }));
    expect(screen.getByText("1 album is waiting for TIDAL to reconnect.")).toBeInTheDocument();
    expect(screen.getByText("Downloads via Deezer are waiting for Deezer to reconnect.")).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "Reconnect" })).toHaveLength(2);
  });

  it("retries the waiting albums once per click", async () => {
    renderNotice([provider("tidal")]);
    const retry = vi.spyOn(api, "retryAuthFailedAlbums").mockReturnValue(new Promise(() => undefined));
    fireEvent.click(await screen.findByRole("button", { name: "Sign in to tidal again" }));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    fireEvent.click(await screen.findByRole("button", { name: "Retrying…" }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it("is closed again when a resolved sign-in problem returns", async () => {
    const queryClient = renderNotice([provider("tidal")]);
    fireEvent.click(await screen.findByRole("button", { name: "Sign in to tidal again" }));
    const health = (providers: Provider[]) => {
      vi.mocked(api.getProviderAuthHealth).mockResolvedValue({ providers } as Awaited<ReturnType<typeof api.getProviderAuthHealth>>);
      return act(() => queryClient.invalidateQueries());
    };
    await health([provider("tidal", { status: "ok", banner: null })]);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Sign in to tidal again" })).toBeNull());
    await health([provider("tidal")]);
    expect(await screen.findByRole("button", { name: "Sign in to tidal again" })).toBeInTheDocument();
    expect(screen.queryByText("3 albums are waiting for TIDAL to reconnect.")).toBeNull();
  });

  it("shows nothing while every service is usable", async () => {
    renderNotice([provider("tidal", { status: "ok", banner: null })]);
    await waitFor(() => expect(api.getProviderAuthHealth).toHaveBeenCalled());
    expect(screen.queryByRole("button")).toBeNull();
  });
});
