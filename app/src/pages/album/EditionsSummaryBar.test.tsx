import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { EditionsSummaryBar } from "./EditionsSummaryBar";

const manual = { decisionLabel: "You chose this edition", decisionAction: "back_to_automatic" };

it.each([
  ["while availability loads", true],
  ["when availability could not be loaded", false],
])("explains a manual choice and can undo it %s", (_name, isLoading) => {
  const onBackToAutomatic = vi.fn();
  render(
    <FluentProvider theme={webLightTheme}>
      <EditionsSummaryBar
        availability={null}
        isLoading={isLoading}
        {...manual}
        onBackToAutomatic={onBackToAutomatic}
        onOpenDialog={() => undefined}
      />
    </FluentProvider>,
  );
  expect(screen.getByText("You chose this edition")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Back to automatic" }));
  expect(onBackToAutomatic).toHaveBeenCalledOnce();
  expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
});
