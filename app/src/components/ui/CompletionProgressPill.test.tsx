import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CompletionProgressPill } from "./CompletionProgressPill";

afterEach(cleanup);

describe("CompletionProgressPill", () => {
  it("renders the count separately from the Fluent ProgressBar with accessible bounds", () => {
    render(
      <FluentProvider theme={webLightTheme}>
        <CompletionProgressPill value={260} total={326} title="260 of 326 tracks downloaded" />
      </FluentProvider>,
    );

    const bar = screen.getByRole("progressbar", { name: "260 of 326 tracks downloaded" });
    const label = screen.getByText("260 / 326");
    // Text must sit outside the bar fill so it keeps full theme contrast in light and dark modes.
    expect(bar.contains(label)).toBe(false);
    expect(bar).toHaveAttribute("aria-valuemin", "0");
    expect(bar).toHaveAttribute("aria-valuemax", "326");
    expect(bar).toHaveAttribute("aria-valuenow", "260");
  });

  it("handles complete and zero-total states safely", () => {
    const { rerender } = render(
      <FluentProvider theme={webLightTheme}>
        <CompletionProgressPill value={12} total={12} />
      </FluentProvider>,
    );
    expect(screen.getByRole("progressbar", { name: "12 of 12" })).toHaveAttribute("aria-valuenow", "12");

    rerender(
      <FluentProvider theme={webLightTheme}>
        <CompletionProgressPill value={0} total={0} />
      </FluentProvider>,
    );
    expect(screen.getByRole("progressbar", { name: "0 of 0" })).toHaveAttribute("aria-valuenow", "0");
    expect(screen.getByText("0 / 0")).toBeInTheDocument();
  });
});
