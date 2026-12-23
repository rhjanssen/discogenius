import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { ReleaseGroupAvailability } from "@/hooks/useAlbumPage";
import { EditionSummary, type EditionSummaryProps } from "./EditionSummary";

type Release = ReleaseGroupAvailability["releases"][number];

const release = (id: number, title: string, disambiguation: string | null = null) =>
  ({ id, title, disambiguation, country: "[\"XE\"]", mediaFormats: ["CD"], trackCount: 11 }) as Release;

const library = (id: number, name: string, quality: string, editionId: number | null) =>
  ({
    id,
    name,
    allowedSourceFormats: [quality],
    selections: editionId ? [{ editionId, monitored: true, representative: true, plans: [] }] : [],
  }) as unknown as ReleaseGroupAvailability["libraries"][number];

function renderSummary(props: Partial<EditionSummaryProps>) {
  render(
    <FluentProvider theme={webLightTheme}>
      <EditionSummary availability={null} albumTitle="Making Movies" onBackToAutomatic={() => undefined} {...props} />
    </FluentProvider>,
  );
}

const availability = (stereo: number | null, spatial: number | null) => ({
  releases: [release(1, "Making Movies"), release(2, "Making Movies", "remaster")],
  libraries: [library(1, "Stereo", "lossless", stereo), library(2, "Spatial", "spatial", spatial)],
}) as unknown as ReleaseGroupAvailability;

it("names one edition once when every library keeps it", () => {
  renderSummary({ availability: availability(1, 1) });
  expect(screen.getByTestId("edition-summary")).toHaveTextContent(/^CD · Europe$/);
});

it("names the edition per library when they differ", () => {
  renderSummary({ availability: availability(2, null) });
  expect(screen.getByTestId("edition-summary")).toHaveTextContent(/^Stereo: remaster · CD · Europe · Spatial: none$/);
});

it("says so when no edition is monitored", () => {
  renderSummary({ availability: availability(null, null) });
  expect(screen.getByTestId("edition-summary")).toHaveTextContent("No edition monitored");
});

it("explains a manual choice and can undo it, also without availability", () => {
  const onBackToAutomatic = vi.fn();
  renderSummary({ decisionLabel: "You chose this edition", decisionAction: "back_to_automatic", onBackToAutomatic });
  expect(screen.getByText("You chose this edition")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Back to automatic" }));
  expect(onBackToAutomatic).toHaveBeenCalledOnce();
});
