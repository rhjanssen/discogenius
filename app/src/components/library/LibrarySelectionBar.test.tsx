import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LibrarySelectionBar } from "./LibrarySelectionBar";

afterEach(cleanup);

describe("LibrarySelectionBar", () => {
  it("names the selection count for screen readers", () => {
    render(
      <LibrarySelectionBar
        selectedCount={1}
        allVisibleSelected={false}
        someVisibleSelected
        onSelectAllVisible={vi.fn()}
        onClearSelection={vi.fn()}
        actions={[]}
      />,
    );

    expect(screen.getByText((_, element) => element?.textContent === "1 selected" && element.children.length > 0)).toBeInTheDocument();
  });
});
