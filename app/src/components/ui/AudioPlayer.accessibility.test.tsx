import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AudioPlayer } from "./AudioPlayer";

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe("AudioPlayer seek control accessibility", () => {
    it("exposes slider state and supports keyboard seeking", () => {
        vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
        vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);

        render(
            <AudioPlayer
                src="/api/files/1/stream"
                knownDuration={120}
                autoPlay={false}
            />
        );

        const audio = document.querySelector("audio");
        const slider = screen.getByRole("slider", { name: "Seek audio" });
        expect(audio).not.toBeNull();
        expect(slider).toHaveAttribute("tabindex", "0");
        expect(slider).toHaveAttribute("aria-valuemin", "0");
        expect(slider).toHaveAttribute("aria-valuemax", "120");
        expect(slider).toHaveAttribute("aria-valuenow", "0");
        expect(slider).toHaveAttribute("aria-valuetext", "0:00 of 2:00");

        fireEvent.timeUpdate(audio!, { target: { currentTime: 30 } });
        expect(slider).toHaveAttribute("aria-valuenow", "30");

        fireEvent.keyDown(slider, { key: "ArrowRight" });
        expect(audio!.currentTime).toBe(31);
        expect(slider).toHaveAttribute("aria-valuenow", "31");

        fireEvent.keyDown(slider, { key: "End" });
        expect(audio!.currentTime).toBe(120);
        expect(slider).toHaveAttribute("aria-valuetext", "2:00 of 2:00");

        fireEvent.keyDown(slider, { key: "ArrowLeft" });
        expect(audio!.currentTime).toBe(119);

        fireEvent.keyDown(slider, { key: "Home" });
        expect(audio!.currentTime).toBe(0);
    });

    it("seeks in a converted stream by starting it at that time", () => {
        vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
        vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
        render(<AudioPlayer src="/mediaFile/stream/1?compatible=1" knownDuration={120} autoPlay={false} />);

        const audio = document.querySelector("audio")!;
        const slider = screen.getByRole("slider", { name: "Seek audio" });
        vi.spyOn(slider, "getBoundingClientRect").mockReturnValue({ left: 0, width: 200 } as DOMRect);
        fireEvent(slider, new MouseEvent("pointerdown", { clientX: 20, button: 0, bubbles: true }));
        expect(slider).toHaveAttribute("aria-valuenow", "12");
        expect(audio.getAttribute("src")).toBe("/mediaFile/stream/1?compatible=1");
        fireEvent(window, new MouseEvent("pointerup", { clientX: 100 }));
        expect(audio.getAttribute("src")).toBe("/mediaFile/stream/1?compatible=1&start=60.00");

        fireEvent.timeUpdate(audio, { target: { currentTime: 5 } });
        expect(slider).toHaveAttribute("aria-valuenow", "65");
    });

    it("drops a drag that is cancelled or outlives its track", () => {
        vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
        vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
        const { rerender } = render(<AudioPlayer src="/first" knownDuration={120} autoPlay={false} />);
        const audio = document.querySelector("audio")!;
        const slider = screen.getByRole("slider", { name: "Seek audio" });
        vi.spyOn(slider, "getBoundingClientRect").mockReturnValue({ left: 0, width: 200 } as DOMRect);
        const drag = () => fireEvent(slider, new MouseEvent("pointerdown", { clientX: 100, button: 0, bubbles: true }));

        drag();
        expect(slider).toHaveAttribute("aria-valuenow", "60");
        fireEvent(window, new MouseEvent("pointercancel"));
        expect(slider).toHaveAttribute("aria-valuenow", "0");

        drag();
        rerender(<AudioPlayer src="/second" knownDuration={120} autoPlay={false} />);
        fireEvent(window, new MouseEvent("pointerup", { clientX: 100 }));
        expect(audio.currentTime).toBe(0);
        expect(slider).toHaveAttribute("aria-valuenow", "0");
    });

    it("keeps an unavailable-duration seek control out of the tab order", () => {
        vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
        vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);

        render(<AudioPlayer src="/api/files/1/stream" autoPlay={false} />);

        const slider = screen.getByRole("slider", { name: "Seek audio" });
        expect(slider).toHaveAttribute("aria-disabled", "true");
        expect(slider).toHaveAttribute("tabindex", "-1");
    });
});
