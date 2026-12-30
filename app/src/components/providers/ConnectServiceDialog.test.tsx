import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type StreamingProviderStatus } from "@/services/api";
import { ConnectServiceDialog } from "./ConnectServiceDialog";

const toast = vi.fn();
vi.mock("@/hooks/useToast", () => ({ useToast: () => ({ toast }) }));

const service = (id: string, name: string, auth: Record<string, unknown>, authenticated = false) => ({
  id, name, authenticated, management: { canAuthenticate: true }, manifest: { id, displayName: name, auth },
}) as unknown as StreamingProviderStatus;

const services = [
  service("tidal", "TIDAL", { kind: "oauth-device" }, true),
  service("deezer", "Deezer", {
    kind: "external",
    setupInstructions: ["Open Deezer."],
    credentialFields: [{ key: "arl", label: "ARL", secret: true, required: true }],
  }),
  service("apple-music", "Apple Music", { kind: "developer-token" }),
];

const onChoose = vi.fn();
const onClose = vi.fn();

function renderDialog(serviceId: string | null, client = new QueryClient()) {
  render(
    <QueryClientProvider client={client}>
      <FluentProvider theme={webLightTheme}>
        <ConnectServiceDialog services={services} serviceId={serviceId} onChoose={onChoose} onClose={onClose} />
      </FluentProvider>
    </QueryClientProvider>,
  );
}

describe("ConnectServiceDialog", () => {
  beforeEach(() => { vi.restoreAllMocks(); toast.mockReset(); onChoose.mockReset(); onClose.mockReset(); });
  afterEach(() => { vi.useRealTimers(); });

  it("offers every service, and says which ones are connected", () => {
    renderDialog("");
    expect(screen.getByRole("button", { name: /TIDAL.*Connected/u })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Deezer/u }));
    expect(onChoose).toHaveBeenCalledWith("deezer");
  });

  it("keeps what you pasted when the service refuses it, and closes when it accepts", async () => {
    const save = vi.spyOn(api, "saveProviderCredentials")
      .mockResolvedValueOnce({ success: true, provider: "deezer", status: { connected: false, message: "This ARL has expired." } } as never)
      .mockResolvedValueOnce({ success: true, provider: "deezer", status: { connected: true } } as never);
    renderDialog("deezer");
    const connect = screen.getByRole("button", { name: "Connect" });
    expect(connect).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/ARL/u), { target: { value: " abc " } });
    fireEvent.click(connect);

    expect(await screen.findByText("This ARL has expired.")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/ARL/u)).toHaveValue(" abc ");

    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(save).toHaveBeenLastCalledWith("deezer", { arl: "abc" });
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Deezer connected" }));
  });

  it("opens the page of the service, shows the code and waits for the sign-in", async () => {
    const popup = { opener: window, close: vi.fn(), location: { replace: vi.fn() } };
    vi.spyOn(window, "open").mockReturnValue(popup as never);
    vi.spyOn(api, "startDeviceLogin").mockResolvedValue({ userCode: "ABCD", url: "https://link.example/ABCD", expiresIn: 300, interval: 1 });
    vi.spyOn(api, "checkDeviceLogin")
      .mockResolvedValueOnce({ logged_in: false })
      .mockResolvedValueOnce({ logged_in: true, user: { username: "someone" } });
    renderDialog("tidal");
    fireEvent.click(screen.getByRole("button", { name: "Sign in to TIDAL" }));

    expect(await screen.findByText("ABCD")).toBeInTheDocument();
    expect(popup.location.replace).toHaveBeenCalledWith("https://link.example/ABCD");
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce(), { timeout: 3000 });
    expect(toast).toHaveBeenCalledOnce();
  });

  it("reads the services again after Cancel: one of the two logins of Apple may have been saved", async () => {
    const client = new QueryClient();
    client.setQueryData(["streamingProviders"], []);
    vi.spyOn(api, "saveProviderCredentials").mockResolvedValue({ success: true } as never);
    vi.spyOn(api, "runAppleWrapperLogin").mockRejectedValue(new Error("The sign-in program does not answer."));
    renderDialog("apple-music", client);
    fireEvent.change(screen.getByLabelText(/token/iu), { target: { value: "saved-token" } });
    fireEvent.change(screen.getByLabelText("Apple ID"), { target: { value: "me@example.com" } });
    fireEvent.change(screen.getByLabelText(/password/iu), { target: { value: "test" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("The sign-in program does not answer.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(client.getQueryState(["streamingProviders"])?.isInvalidated).toBe(true);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("asks for the code of Apple before it says that lossless music works", async () => {
    vi.spyOn(api, "runAppleWrapperLogin").mockResolvedValue(undefined);
    const status = vi.spyOn(api, "getAppleWrapperStatus").mockResolvedValue({ status: "waiting_for_2fa", message: "" });
    const send = vi.spyOn(api, "submitAppleWrapper2fa").mockResolvedValue(undefined);
    renderDialog("apple-music");
    fireEvent.change(screen.getByLabelText("Apple ID"), { target: { value: "me@example.com" } });
    expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    fireEvent.change(await screen.findByLabelText("Verification code"), { target: { value: "123456" } });
    expect(onClose).not.toHaveBeenCalled();
    status.mockResolvedValue({ status: "success", message: "" });
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));
    await waitFor(() => expect(send).toHaveBeenCalledWith("123456"));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce(), { timeout: 4000 });
  });
});
