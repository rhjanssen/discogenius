import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CreditedScope } from "@contracts/config";
import { api } from "@/services/api";
import { CreditedAlbumsSetting } from "./CreditedAlbumsSetting";

describe("CreditedAlbumsSetting", () => {
    const onChange = vi.fn();
    const show = (value: CreditedScope, duplicatesRemoved = true) => render(
        <FluentProvider theme={webLightTheme}>
            <QueryClientProvider client={new QueryClient()}>
                <CreditedAlbumsSetting value={value} duplicatesRemoved={duplicatesRemoved} onChange={onChange} />
            </QueryClientProvider>
        </FluentProvider>,
    );

    beforeEach(() => {
        onChange.mockReset();
        vi.spyOn(api, "getCreditedAlbums").mockResolvedValue({
            shared: { albums: 30, files: 300, bytes: 0 }, appearsOn: { albums: 1200, files: 9000, bytes: 0 },
        });
        vi.spyOn(api, "getMonitoringStatus").mockResolvedValue({ config: { removeUnmonitoredFiles: true } } as never);
    });

    it("says how many albums leave, and changes nothing until that is confirmed", async () => {
        show("release_and_track_credit");
        await screen.findByText(/You have 1,200 albums because of this/);
        fireEvent.click(screen.getByRole("radio", { name: /Only their own albums/ }));
        expect(await screen.findByText(/1,230 albums with 9,300 files .* Their files are removed/)).toBeInTheDocument();
        fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
        expect(onChange).not.toHaveBeenCalled();
    });

    it("counts only the albums the new choice leaves out", async () => {
        show("release_and_track_credit");
        await screen.findByText(/You have 1,200 albums because of this/);
        fireEvent.click(screen.getByRole("radio", { name: /Also albums they share/ }));
        expect(await screen.findByText(/1,200 albums with 9,000 files/)).toBeInTheDocument();
        fireEvent.click(await screen.findByRole("button", { name: "Keep fewer" }));
        expect(onChange).toHaveBeenCalledWith("release_credit");
    });

    it("asks nothing when no album leaves", async () => {
        const { unmount } = show("primary_only");
        fireEvent.click(screen.getByRole("radio", { name: /Also albums by others/ }));
        expect(onChange).toHaveBeenLastCalledWith("release_and_track_credit");
        unmount();

        show("release_and_track_credit", false);
        fireEvent.click(screen.getByRole("radio", { name: /Only their own albums/ }));
        await waitFor(() => expect(onChange).toHaveBeenLastCalledWith("primary_only"));
        expect(screen.queryByRole("dialog")).toBeNull();
    });
});
