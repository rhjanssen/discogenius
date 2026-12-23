import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { DetailHeader } from "./DetailHeader";

it("shows a wide photo in place of the portrait, and passes its load on", () => {
  const onLoad = vi.fn();
  const { container, rerender } = render(
    <DetailHeader artwork={<span>portrait</span>} photo={{ src: "/wide.jpg", onLoad }}>
      <h1>Bastille</h1>
    </DetailHeader>,
  );
  const photo = container.querySelector("img")!;
  expect(photo.getAttribute("src")).toBe("/wide.jpg");
  expect(photo.alt).toBe("");
  expect(screen.queryByText("portrait")).toBeNull();
  fireEvent.load(photo);
  expect(onLoad).toHaveBeenCalledOnce();

  rerender(<DetailHeader artwork={<span>portrait</span>} photo={null}><h1>Bastille</h1></DetailHeader>);
  expect(container.querySelector("img")).toBeNull();
  expect(screen.getByText("portrait")).toBeTruthy();
});
