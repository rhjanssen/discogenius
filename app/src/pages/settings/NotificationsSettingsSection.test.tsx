import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { NotificationsConfigContract } from "@contracts/config";
import { api } from "@/services/api";
import { NotificationsSettingsSection } from "./NotificationsSettingsSection";

it("sets up a service, tells why a test message failed, and forgets the address of the previous service", async () => {
  const config: NotificationsConfigContract = {
    enabled: false, service: "ntfy", url: "", token_configured: false,
  };
  vi.spyOn(api, "getNotificationsConfig").mockImplementation(async () => ({ ...config }));
  vi.spyOn(api, "updateNotificationsConfig").mockImplementation(async ({ token, ...updates }) => {
    // Typing an address is slow to save.
    if (updates.url) await new Promise((resolve) => setTimeout(resolve, 50));
    Object.assign(config, updates, token === undefined ? {} : { token_configured: token !== "" });
  });
  const test = vi.spyOn(api, "testNotifications").mockResolvedValueOnce({ error: "the token was refused" }).mockResolvedValue({ error: null });
  render(
    <FluentProvider theme={webLightTheme}>
      <QueryClientProvider client={new QueryClient()}><NotificationsSettingsSection /></QueryClientProvider>
    </FluentProvider>,
  );

  fireEvent.click(await screen.findByRole("switch", { name: /Send messages/ }));
  const button = await screen.findByRole("button", { name: "Send a test message" });
  expect(button).toHaveAttribute("aria-disabled", "true");
  const address = screen.getByLabelText("Address");
  fireEvent.change(address, { target: { value: "https://ntfy.sh/x" } });
  fireEvent.blur(address);
  await waitFor(() => expect(button).not.toHaveAttribute("aria-disabled"));
  fireEvent.click(button);
  expect(await screen.findByText("The message was not sent: the token was refused.")).toBeInTheDocument();
  fireEvent.click(button);
  expect(await screen.findByText("Message sent.")).toBeInTheDocument();
  expect(test).toHaveBeenCalledTimes(2);

  fireEvent.change(address, { target: { value: "https://ntfy.sh/y" } });
  fireEvent.blur(address);
  fireEvent.change(screen.getByLabelText("Service"), { target: { value: "gotify" } });
  expect(await screen.findByLabelText("Application token")).toBeInTheDocument();
  await new Promise((resolve) => setTimeout(resolve, 100));
  await waitFor(() => expect(config).toMatchObject({ enabled: true, service: "gotify", url: "" }));
});
