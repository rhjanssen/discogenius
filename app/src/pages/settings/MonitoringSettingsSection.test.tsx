import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/services/api";
import { MonitoringSettingsSection } from "./MonitoringSettingsSection";

vi.mock("@/hooks/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderSection(overrides?: { recycleBinDays?: number; recycleBinPath?: string }) {
  vi.spyOn(api, "getQualityConfig").mockResolvedValue({
    upgrade_existing_files: false,
  } as Awaited<ReturnType<typeof api.getQualityConfig>>);
  vi.spyOn(api, "getMetadataConfig").mockResolvedValue({} as Awaited<ReturnType<typeof api.getMetadataConfig>>);
  vi.spyOn(api, "getPathConfig").mockResolvedValue({} as Awaited<ReturnType<typeof api.getPathConfig>>);
  vi.spyOn(api, "getNamingConfig").mockResolvedValue({} as Awaited<ReturnType<typeof api.getNamingConfig>>);
  vi.spyOn(api, "getMonitoringStatus").mockResolvedValue({
    config: {
      enabled: true,
      monitorNewArtists: false,
      removeUnmonitoredFiles: false,
      removeStrayFiles: false,
      recycleBinDays: overrides?.recycleBinDays ?? 14,
      recycleBinPath: overrides?.recycleBinPath ?? "",
      checkInProgress: false,
    },
  } as Awaited<ReturnType<typeof api.getMonitoringStatus>>);

  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FluentProvider theme={webLightTheme}>
        <MonitoringSettingsSection />
      </FluentProvider>
    </QueryClientProvider>,
  );
}

describe("MonitoringSettingsSection", () => {
  it("gives each preview link a distinct accessible name while keeping concise visible text", async () => {
    renderSection();

    const unmonitoredLink = await screen.findByRole("button", {
      name: "Show unmonitored files that would be removed",
    });
    const strayLink = screen.getByRole("button", {
      name: "Show stray files that would be removed",
    });

    expect(unmonitoredLink).toHaveTextContent("Show what would be removed");
    expect(strayLink).toHaveTextContent("Show what would be removed");
    expect(unmonitoredLink).not.toBe(strayLink);
  });

  it("associates every form field with an id or name and a matching label", async () => {
    renderSection({ recycleBinDays: 14 });
    await screen.findByRole("spinbutton", { name: "Recycle bin cleanup (days)" });

    const fields = Array.from(document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea"));
    expect(fields.length).toBeGreaterThanOrEqual(7);

    for (const field of fields) {
      expect(Boolean(field.id || field.name), `missing id/name on ${field.outerHTML}`).toBe(true);
      const label = field.id
        ? document.querySelector(`label[for="${CSS.escape(field.id)}"]`)
        : field.closest("label");
      expect(label, `missing <label> for ${field.outerHTML}`).not.toBeNull();
    }
  });
});
