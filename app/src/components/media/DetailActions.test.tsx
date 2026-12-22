import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DetailActions } from "./DetailActions";

function renderActions(props: Parameters<typeof DetailActions>[0]) {
  render(<FluentProvider theme={webLightTheme}><DetailActions {...props} /></FluentProvider>);
}

describe("DetailActions", () => {
  it("offers the menu-only actions while every other action still fits", async () => {
    const deleteFiles = vi.fn();
    renderActions({
      actions: [{ key: "monitor", label: "Monitor", onClick: vi.fn() }],
      menuActions: [{ key: "delete-files", label: "Delete files...", onClick: deleteFiles }],
    });

    expect(screen.getByRole("button", { name: "Monitor" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete files..." }));
    expect(deleteFiles).toHaveBeenCalledOnce();
  });

  it("keeps an unavailable action focusable, so its explanation can be read, but does not run it", async () => {
    const curate = vi.fn();
    renderActions({
      actions: [{ key: "curate", label: "Curate", disabled: true, tooltip: "Monitor this artist to curate its library", onClick: curate }],
    });

    const button = screen.getByRole("button", { name: "Curate" });
    button.focus();
    expect(button).toHaveFocus();
    fireEvent.click(button);
    expect(curate).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "More actions" })).not.toBeInTheDocument();
  });
});
