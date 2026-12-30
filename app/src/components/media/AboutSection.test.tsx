import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AboutSection } from "./AboutSection";

afterEach(cleanup);

describe("AboutSection", () => {
  it("opens a long text in place, and only then shows its links and its source", () => {
    render(
      <AboutSection attribution="Written by a critic">
        <span>{"word ".repeat(200)}</span><a href="/hidden">Hidden detail</a>
      </AboutSection>,
    );

    const toggle = screen.getByRole("button", { name: "Read more" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "Hidden detail" })).toBeNull();
    expect(screen.queryByText("Written by a critic")).toBeNull();
    const preview = screen.getByText(/word word…$/);
    expect(preview.textContent?.length).toBeLessThanOrEqual(421);

    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("link", { name: "Hidden detail" })).toHaveAttribute("href", "/hidden");
    expect(screen.getByText("Written by a critic")).toBeInTheDocument();
  });

  it("shows a short text whole, without a button", () => {
    render(<AboutSection attribution="Written by a critic">Short <a href="/artist/1">introduction</a>.</AboutSection>);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("link", { name: "introduction" })).toBeInTheDocument();
    expect(screen.getByText("Written by a critic")).toBeInTheDocument();
  });

  it("ends the preview in one ellipsis, without the punctuation before it", () => {
    render(<AboutSection>{`${"a".repeat(407)} containing.. extra words beyond the preview limit`}</AboutSection>);
    expect(screen.getByText(/[^.…]…$/).textContent).toMatch(/ containing…$/);
  });
});
