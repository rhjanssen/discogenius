import { act, render, screen } from "@testing-library/react";
import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PageLoading } from "./PageLoading";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

test("a page that loads at once shows no spinner, a slow one says what it waits for", () => {
  render(<FluentProvider theme={webLightTheme}><PageLoading label="Getting the artist from MusicBrainz…" /></FluentProvider>);
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();

  act(() => void vi.advanceTimersByTime(400));
  expect(screen.getByRole("progressbar", { name: "Getting the artist from MusicBrainz…" })).toBeInTheDocument();
});
