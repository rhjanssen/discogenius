import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import type { CurationOutcomeContract, RejectedOfferContract } from "@contracts/catalog";
import {
  RejectedOffersDisclosure,
  type RejectedOffersDisclosureProps,
} from "./RejectedOffersDisclosure";

const sampleOffer: RejectedOfferContract = {
  id: 101,
  editionMbid: "rel-deluxe",
  editionTitle: "Doom Days (Deluxe)",
  provider: "tidal",
  providerId: "tidal-999",
  providerTitle: "Doom Days (Karaoke)",
  providerVersion: "Karaoke",
  providerUrl: "https://tidal.com/album/tidal-999",
  availability: "available",
  relation: "overlap",
  decisionSource: "automatic",
  confidence: 0.2,
  method: "derivative_release",
  reason: "Karaoke version by another artist",
  matchedTrackCount: 0,
  sourceTrackCount: 11,
  targetTrackCount: 11,
  evidence: { reason: "Karaoke version by another artist" },
  updatedAt: "2026-12-26 10:00:00",
};

const sampleOutcome: CurationOutcomeContract = {
  libraryId: 1,
  libraryName: "Stereo",
  outcome: "waiting",
  replacementTitle: "Doom Days (This Got Out of Hand)",
  covered: 4,
  total: 11,
  updatedAt: "2026-12-26 10:00:00",
};

function renderDisclosure(props: RejectedOffersDisclosureProps) {
  return render(
    <FluentProvider theme={webLightTheme}>
      <RejectedOffersDisclosure {...props} />
    </FluentProvider>,
  );
}

it("renders nothing when there are no rejected offers or extra curation outcomes", () => {
  renderDisclosure({ rejectedOffers: [], curationOutcomes: [] });
  expect(screen.queryByTestId("rejected-offers-disclosure")).toBeNull();
});

it("stays collapsed by default and expands to show rejected offer details", () => {
  renderDisclosure({ rejectedOffers: [sampleOffer] });
  const trigger = screen.getByRole("button", { name: "Why other services weren't chosen (1)" });
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("Karaoke version by another artist")).toBeNull();

  fireEvent.click(trigger);
  expect(trigger).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("TIDAL")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Doom Days (Karaoke) · Karaoke" })).toHaveAttribute(
    "href",
    "https://tidal.com/album/tidal-999",
  );
  expect(screen.getByText("for Doom Days (Deluxe)")).toBeInTheDocument();
  expect(screen.getByText("Karaoke version by another artist")).toBeVisible();
  expect(screen.getByText("Matched 0 of 11 tracks (11 on service)")).toBeInTheDocument();
});

it("hides a single curation outcome when EditionSummary already shows decisionLabel", () => {
  renderDisclosure({
    rejectedOffers: [],
    curationOutcomes: [sampleOutcome],
    decisionLabel: "Waiting for replacement: 4 of 11 tracks covered",
  });
  expect(screen.queryByTestId("rejected-offers-disclosure")).toBeNull();
});

it("shows curation outcomes when decisionLabel is absent or multiple libraries have outcomes", () => {
  renderDisclosure({
    rejectedOffers: [],
    curationOutcomes: [
      sampleOutcome,
      { ...sampleOutcome, libraryId: 2, libraryName: "Spatial", outcome: "replaced", covered: null, total: null },
    ],
    decisionLabel: "Waiting for replacement: 4 of 11 tracks covered",
  });
  const trigger = screen.getByRole("button", { name: "Why this album was unmonitored" });
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(trigger);
  expect(screen.getByText("Stereo: waiting for replacement (4 of 11 tracks covered)")).toBeVisible();
  expect(
    screen.getByText("Spatial: unmonitored by curation — its songs are on Doom Days (This Got Out of Hand)"),
  ).toBeVisible();
});
