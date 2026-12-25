import { fireEvent, render, screen } from "@testing-library/react";
import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { afterEach, expect, it, vi } from "vitest";
import { Toaster } from "@/components/ui/toaster";
import { useAlbumDownload } from "@/hooks/useAlbumDownload";
import { api } from "@/services/api";

function DownloadButton() {
  const { downloadAlbum } = useAlbumDownload();
  return <button onClick={() => void downloadAlbum("album", "Bad Blood")}>Download</button>;
}

afterEach(() => { vi.restoreAllMocks(); });

it("says so when no service has the album yet, since the page shows nothing new", async () => {
  vi.spyOn(api, "addAlbum").mockResolvedValue({ commandIds: [] } as never);
  render(<FluentProvider theme={webLightTheme}><Toaster /><DownloadButton /></FluentProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Download" }));
  expect(await screen.findByText("Looking for this album")).toBeTruthy();
});
