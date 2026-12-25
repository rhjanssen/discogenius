import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ScrollRestoration from "./ScrollRestoration";

const scrollTo = vi.fn();

function open(type: "navigate" | "reload") {
  vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type } as unknown as PerformanceEntry]);
  render(<MemoryRouter initialEntries={[{ pathname: "/system/status", key: "default" }]}><ScrollRestoration /></MemoryRouter>);
}

beforeEach(() => {
  vi.stubGlobal("scrollTo", scrollTo);
  sessionStorage.setItem("discogenius-scroll-positions", JSON.stringify({ default: 715 }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  scrollTo.mockReset();
  sessionStorage.clear();
});

it("opens an address at the top, whatever page was open in this tab before", () => {
  open("navigate");
  expect(scrollTo.mock.calls.map(([options]) => options.top)).toEqual([0]);
});

it("keeps the place on the page when it is reloaded", () => {
  open("reload");
  expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 715 }));
});
