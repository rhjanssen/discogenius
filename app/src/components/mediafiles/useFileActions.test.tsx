import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { api } from "@/services/api";
import { useFileActions } from "./useFileActions";

const onDeleted = vi.fn();

function AlbumFiles() {
  const { actions, dialogs } = useFileActions({ kind: "album", id: "42", name: "Doom Days", editionId: 7 }, onDeleted);
  return (
    <>
      {actions.map((action) => (
        <button key={action.key} disabled={action.disabled} onClick={() => action.onClick?.()}>{action.label}</button>
      ))}
      {dialogs}
    </>
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
  onDeleted.mockReset();
  render(<FluentProvider theme={webLightTheme}><AlbumFiles /></FluentProvider>);
});

it("previews renames for the edition in view", async () => {
  const preview = vi.spyOn(api, "getLibraryRenamePreview").mockResolvedValue({ items: [] });
  fireEvent.click(screen.getByText("Rename files..."));
  expect(await screen.findByRole("dialog", { name: "Preview Album Rename" })).toBeInTheDocument();
  expect(preview).toHaveBeenCalledWith({ albumId: "42", editionId: 7, limit: 1000 });
});

it("deletes the files of the album in every library, and unmonitors only when asked", async () => {
  const remove = vi.spyOn(api, "deleteAlbumFiles").mockResolvedValue({ deleted: 3 });
  fireEvent.click(screen.getByText("Delete files..."));
  expect(remove).not.toHaveBeenCalled();

  fireEvent.click(await screen.findByRole("checkbox", { name: "Also unmonitor this album" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete files" }));
  await waitFor(() => expect(onDeleted).toHaveBeenCalled());
  expect(remove).toHaveBeenCalledWith("42", { unmonitor: true, allLibraries: true });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("keeps the question open when deleting fails, so it can be tried again", async () => {
  vi.spyOn(api, "deleteAlbumFiles").mockRejectedValue(new Error("Library folder is read-only"));
  fireEvent.click(screen.getByText("Delete files..."));
  fireEvent.click(await screen.findByRole("button", { name: "Delete files" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Delete files" })).toBeEnabled());
  expect(onDeleted).not.toHaveBeenCalled();
});

it("starts no other file action while one is loading", async () => {
  let finish = (_result: unknown) => {};
  vi.spyOn(api, "getLibraryRenamePreview").mockReturnValue(new Promise((resolve) => { finish = resolve; }) as never);
  fireEvent.click(screen.getByText("Rename files..."));
  await waitFor(() => expect(screen.getByText("Write tags...")).toBeDisabled());
  expect(screen.getByText("Delete files...")).toBeDisabled();
  finish({ items: [] });
  expect(await screen.findByRole("dialog", { name: "Preview Album Rename" })).toBeInTheDocument();
});
