import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { CatalogConfigContract } from "@contracts/config";
import { api } from "@/services/api";
import { MetadataSourceSettingsSection } from "./MetadataSourceSettingsSection";

describe("MetadataSourceSettingsSection", () => {
    let config: CatalogConfigContract;
    let updateCatalog: MockInstance<Parameters<typeof api.updateCatalogConfig>, ReturnType<typeof api.updateCatalogConfig>>;
    let checkMonitoringNow: MockInstance<Parameters<typeof api.checkMonitoringNow>, ReturnType<typeof api.checkMonitoringNow>>;

    const renderSection = () => render(
        <FluentProvider theme={webLightTheme}>
            <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
                <MetadataSourceSettingsSection />
            </QueryClientProvider>
        </FluentProvider>,
    );

    beforeEach(() => {
        config = {
            source: "servarr",
            musicbrainz_host: "192.168.1.100",
        };
        vi.spyOn(api, "getCatalogConfig").mockImplementation(async () => ({ ...config }));
        vi.spyOn(api, "getQualityConfig").mockResolvedValue({} as never);
        vi.spyOn(api, "getMetadataConfig").mockResolvedValue({ enable_discovery: true } as never);
        vi.spyOn(api, "getPathConfig").mockResolvedValue({} as never);
        vi.spyOn(api, "getNamingConfig").mockResolvedValue({} as never);
        updateCatalog = vi.spyOn(api, "updateCatalogConfig").mockImplementation(async (updates) => {
            Object.assign(config, updates);
            return { success: true, activeSource: config.source };
        });
        checkMonitoringNow = vi.spyOn(api, "checkMonitoringNow").mockResolvedValue({
            success: true,
            commandId: 42,
            message: "Queued a metadata refresh command.",
        } as never);
    });

    it("offers an optional monitored refresh prompt after saving a catalog mode switch without auto-refreshing", async () => {
        renderSection();
        const localOption = await screen.findByRole("radio", { name: /Local MusicBrainz database/ });
        expect(screen.queryByTestId("catalog-mode-switch-notice")).toBeNull();

        fireEvent.click(localOption);
        await waitFor(() => expect(updateCatalog).toHaveBeenCalledWith({ source: "musicbrainz" }));

        const notice = await screen.findByTestId("catalog-mode-switch-notice");
        expect(notice.textContent).toContain("Switched to Local MusicBrainz database");
        expect(notice.textContent).toContain("Existing library data and manual choices are kept.");
        expect(notice.textContent).toContain("Verify the host above before refreshing.");
        expect(checkMonitoringNow).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("button", { name: "Refresh monitored artists now" }));
        await waitFor(() => expect(checkMonitoringNow).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(screen.queryByTestId("catalog-mode-switch-notice")).toBeNull());
    });

    it("allows dismissing the prompt without refreshing", async () => {
        config.source = "musicbrainz";
        renderSection();
        fireEvent.click(await screen.findByRole("radio", { name: /MusicBrainz metadata through Servarr/ }));

        const notice = await screen.findByTestId("catalog-mode-switch-notice");
        expect(notice.textContent).toContain("Switched to MusicBrainz metadata through Servarr");
        expect(notice.textContent).not.toContain("Verify the host above before refreshing.");

        fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
        expect(screen.queryByTestId("catalog-mode-switch-notice")).toBeNull();
        expect(checkMonitoringNow).not.toHaveBeenCalled();
    });

    it("does not show the refresh prompt when saving the mode switch fails", async () => {
        updateCatalog.mockRejectedValueOnce(new Error("save failed"));
        renderSection();
        const localOption = await screen.findByRole("radio", { name: /Local MusicBrainz database/ });

        fireEvent.click(localOption);
        await waitFor(() => expect(updateCatalog).toHaveBeenCalledWith({ source: "musicbrainz" }));
        await waitFor(() => expect(screen.getByRole("radio", { name: /MusicBrainz metadata through Servarr/ })).toBeChecked());
        expect(screen.queryByTestId("catalog-mode-switch-notice")).toBeNull();
        expect(checkMonitoringNow).not.toHaveBeenCalled();
    });

    it("keeps the prompt visible when queueing the refresh fails so the user can retry", async () => {
        checkMonitoringNow.mockRejectedValueOnce(new Error("queue busy"));
        renderSection();
        fireEvent.click(await screen.findByRole("radio", { name: /Local MusicBrainz database/ }));

        await screen.findByTestId("catalog-mode-switch-notice");
        fireEvent.click(screen.getByRole("button", { name: "Refresh monitored artists now" }));

        await waitFor(() => expect(checkMonitoringNow).toHaveBeenCalledTimes(1));
        expect(screen.getByTestId("catalog-mode-switch-notice")).toBeInTheDocument();
    });
});
