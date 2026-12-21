import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Dialog, DialogBody, DialogSurface, DialogTitle, FluentProvider, webLightTheme } from "@fluentui/react-components";
import { TrackRowActions } from "./TrackRowActions";

afterEach(cleanup);

// TrackList opens Track info the same way: controlled `open`, no DialogTrigger.
function TrackRowWithInfoDialog() {
  const [open, setOpen] = useState(false);
  return (
    <FluentProvider theme={webLightTheme}>
      <TrackRowActions isMonitored isLocked={false} isDownloaded canShowInfo onShowInfo={() => setOpen(true)} />
      <Dialog open={open} onOpenChange={(_, data) => setOpen(data.open)}>
        <DialogSurface>
          <DialogBody>
            <DialogTitle>Track info</DialogTitle>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </FluentProvider>
  );
}

describe("TrackRowActions", () => {
  it("returns focus to the Track info button when the dialog closes", async () => {
    render(<TrackRowWithInfoDialog />);
    const infoButton = screen.getByRole("button", { name: "Track info" });

    infoButton.focus();
    fireEvent.click(infoButton);
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    fireEvent.keyDown(document.activeElement ?? dialog, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(infoButton));
  });
});
