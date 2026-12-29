import { useState } from "react";
import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import FilterMenu, { type FilterGroup } from "./FilterMenu";

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

function renderFilterMenu(ui: React.ReactElement) {
    return render(
        <FluentProvider theme={webLightTheme}>
            {ui}
        </FluentProvider>,
    );
}

describe("FilterMenu", () => {
    it("hides Clear filters when no filters are active", () => {
        const groups: FilterGroup[] = [
            {
                name: "library",
                label: "Library type",
                single: true,
                options: [
                    { value: "all", label: "All types" },
                    { value: "stereo", label: "Stereo only" },
                ],
                checked: ["all"],
                onChange: vi.fn(),
            },
            {
                name: "monitoring",
                label: "Monitoring",
                options: [
                    { value: "onlyMonitored", label: "Monitored" },
                    { value: "onlyUnmonitored", label: "Unmonitored" },
                ],
                checked: [],
                onChange: vi.fn(),
            },
        ];

        renderFilterMenu(<FilterMenu groups={groups} />);
        fireEvent.click(screen.getByRole("button", { name: "Filters" }));

        expect(screen.getByRole("menuitemradio", { name: "All types" })).toBeInTheDocument();
        expect(screen.queryByRole("menuitem", { name: "Clear filters" })).toBeNull();
    });

    it("renders Clear filters when activeCount > 0 and resets active single-choice and multi-select groups", () => {
        const onLibraryChange = vi.fn();
        const onMonitoringChange = vi.fn();
        const onInactiveChange = vi.fn();

        const groups: FilterGroup[] = [
            {
                name: "library",
                label: "Library type",
                single: true,
                options: [
                    { value: "all", label: "All types" },
                    { value: "spatial", label: "Spatial only" },
                ],
                checked: ["spatial"],
                onChange: onLibraryChange,
            },
            {
                name: "monitoring",
                label: "Monitoring",
                options: [
                    { value: "onlyMonitored", label: "Monitored" },
                    { value: "onlyUnmonitored", label: "Unmonitored" },
                ],
                checked: ["onlyMonitored"],
                onChange: onMonitoringChange,
            },
            {
                name: "lock",
                label: "Lock",
                options: [
                    { value: "onlyLocked", label: "Locked" },
                ],
                checked: [],
                onChange: onInactiveChange,
            },
        ];

        renderFilterMenu(<FilterMenu groups={groups} />);
        fireEvent.click(screen.getByRole("button", { name: "Filters (2)" }));

        const clearItem = screen.getByRole("menuitem", { name: "Clear filters" });
        expect(clearItem).toBeInTheDocument();
        expect(clearItem.previousElementSibling).toHaveClass("fui-MenuDivider");

        fireEvent.click(clearItem);

        expect(onLibraryChange).toHaveBeenCalledTimes(1);
        expect(onLibraryChange).toHaveBeenCalledWith(["all"]);
        expect(onMonitoringChange).toHaveBeenCalledTimes(1);
        expect(onMonitoringChange).toHaveBeenCalledWith([]);
        expect(onInactiveChange).not.toHaveBeenCalled();
    });

    it("clears multiple active groups sharing one state object in a single click", () => {
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

        function StatefulHarness() {
            const [library, setLibrary] = useState("spatial");
            const [shared, setShared] = useState({ outcomes: ["failed"], mediaKinds: ["album"] });

            return (
                <FilterMenu
                    groups={[
                        {
                            name: "library",
                            label: "Library type",
                            single: true,
                            options: [
                                { value: "all", label: "All types" },
                                { value: "spatial", label: "Spatial only" },
                            ],
                            checked: [library],
                            onChange: ([next]) => setLibrary(next),
                        },
                        {
                            name: "outcomes",
                            label: "Outcome",
                            options: [{ value: "failed", label: "Failed" }],
                            checked: shared.outcomes,
                            onChange: (checked) => setShared({ ...shared, outcomes: checked }),
                        },
                        {
                            name: "mediaKinds",
                            label: "Library",
                            options: [{ value: "album", label: "Albums" }],
                            checked: shared.mediaKinds,
                            onChange: (checked) => setShared({ ...shared, mediaKinds: checked }),
                        },
                    ]}
                />
            );
        }

        renderFilterMenu(<StatefulHarness />);
        fireEvent.click(screen.getByRole("button", { name: "Filters (3)" }));
        fireEvent.click(screen.getByRole("menuitem", { name: "Clear filters" }));

        const trigger = screen.getByRole("button", { name: "Filters" });
        expect(trigger).toBeInTheDocument();

        fireEvent.click(trigger);
        expect(screen.getByRole("menuitemradio", { name: "All types" })).toHaveAttribute("aria-checked", "true");
        expect(screen.getByRole("menuitemcheckbox", { name: "Failed" })).toHaveAttribute("aria-checked", "false");
        expect(screen.getByRole("menuitemcheckbox", { name: "Albums" })).toHaveAttribute("aria-checked", "false");
        expect(screen.queryByRole("menuitem", { name: "Clear filters" })).toBeNull();
        expect(errorSpy).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();
    });
});
