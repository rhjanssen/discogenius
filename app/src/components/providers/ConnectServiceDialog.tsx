import { useEffect, useState, type ReactNode } from "react";
import {
  Badge,
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  Input,
  Link,
  MessageBar,
  MessageBarBody,
  Spinner,
  Text,
  Textarea,
  makeStyles,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ProviderMark } from "@/components/ui/ProviderMark";
import { useToast } from "@/hooks/useToast";
import { api, type StreamingProviderStatus } from "@/services/api";

const useStyles = makeStyles({
  title: { display: "flex", alignItems: "center", columnGap: tokens.spacingHorizontalS },
  content: { display: "flex", flexDirection: "column", rowGap: tokens.spacingVerticalL },
  services: { display: "flex", flexDirection: "column", rowGap: tokens.spacingVerticalS },
  service: { justifyContent: "flex-start", columnGap: tokens.spacingHorizontalM },
  serviceName: { flexGrow: 1, textAlign: "start" },
  steps: {
    margin: 0,
    paddingInlineStart: tokens.spacingHorizontalXL,
    display: "flex",
    flexDirection: "column",
    rowGap: tokens.spacingVerticalXS,
  },
  // A password input cannot hold the several lines of a copied request.
  masked: { WebkitTextSecurity: "disc", minHeight: "96px" },
  code: {
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeHero800,
    lineHeight: tokens.lineHeightHero800,
    fontWeight: tokens.fontWeightBold,
    textAlign: "center",
  },
});

type ServiceProps = {
  service: StreamingProviderStatus;
  onCancel: () => void;
  onConnected: (message?: string | null) => void;
};

const messageOf = (error: unknown) => error instanceof Error ? error.message : "The service could not be connected.";

function ServiceForm({ service, error, action, onCancel, children }: {
  service: StreamingProviderStatus;
  error?: unknown;
  action?: ReactNode;
  onCancel: () => void;
  children: ReactNode;
}) {
  const styles = useStyles();
  return (
    <DialogBody>
      <DialogTitle>
        <span className={styles.title}>
          <ProviderMark provider={service.id} size={28} />
          {service.authenticated ? `Renew the login of ${service.name}` : `Connect ${service.name}`}
        </span>
      </DialogTitle>
      <DialogContent className={styles.content}>
        {children}
        {error ? (
          <MessageBar intent="error" layout="multiline"><MessageBarBody>{messageOf(error)}</MessageBarBody></MessageBar>
        ) : null}
      </DialogContent>
      <DialogActions>
        <Button appearance="secondary" onClick={onCancel}>Cancel</Button>
        {action}
      </DialogActions>
    </DialogBody>
  );
}

/** The service shows a code; the person enters it on the site of the service. */
function DeviceLogin({ service, onCancel, onConnected }: ServiceProps) {
  const styles = useStyles();
  const start = useMutation({
    mutationFn: async () => {
      // A browser only allows a new window during the click, so it opens before the address is known.
      const popup = window.open("", "_blank", "popup=yes,width=520,height=720");
      if (popup) popup.opener = null;
      try {
        const login = await api.startDeviceLogin(service.id);
        if (login.alreadyLoggedIn) popup?.close();
        else popup?.location.replace(login.url);
        return login;
      } catch (error) {
        popup?.close();
        throw error;
      }
    },
    onSuccess: (login) => { if (login.alreadyLoggedIn) onConnected(); },
  });
  const login = start.data?.alreadyLoggedIn ? undefined : start.data;
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    setExpired(false);
    if (!login) return;
    const timer = setTimeout(() => setExpired(true), login.expiresIn * 1000);
    return () => clearTimeout(timer);
  }, [login]);

  const waiting = Boolean(login) && !expired;
  useQuery({
    queryKey: ["device-login", service.id, login?.userCode],
    queryFn: async () => {
      const answer = await api.checkDeviceLogin(service.id);
      if (answer.logged_in) onConnected(answer.user?.username ? `Signed in as ${answer.user.username}.` : null);
      return answer;
    },
    enabled: waiting,
    refetchInterval: ({ state }) => state.data?.logged_in ? false : Math.max(1, login?.interval ?? 1) * 1000,
    refetchIntervalInBackground: true,
    retry: false,
    gcTime: 0,
  });

  return (
    <ServiceForm
      service={service}
      onCancel={onCancel}
      error={start.error ?? (expired ? new Error("The code has expired. Sign in again for a new one.") : null)}
      action={waiting ? null : (
        <Button appearance="primary" disabled={start.isPending} onClick={() => start.mutate()}>
          {start.isPending ? "Opening…" : `Sign in to ${service.name}`}
        </Button>
      )}
    >
      {waiting && login ? (
        <>
          <Text>
            Enter this code on the page of {service.name}. If no window opened,{" "}
            <Link href={login.url} target="_blank" rel="noopener noreferrer" inline>open the page yourself</Link>.
          </Text>
          <Text className={styles.code}>{login.userCode}</Text>
          <Spinner size="tiny" label={`Waiting for ${service.name}…`} />
        </>
      ) : (
        <Text>{service.name} opens in a new window and asks for a code. The code appears here.</Text>
      )}
    </ServiceForm>
  );
}

/** The service is reached with something the person copies from a browser. */
function CredentialForm({ service, onCancel, onConnected }: ServiceProps) {
  const styles = useStyles();
  const { credentialFields: fields = [], setupIntro, setupInstructions = [] } = service.manifest?.auth ?? {};
  const [values, setValues] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: async () => {
      const { status } = await api.saveProviderCredentials(service.id, Object.fromEntries(
        fields.map(({ key }) => [key, values[key]?.trim() ?? ""]),
      ));
      if (!status?.connected) throw new Error(status?.message || `${service.name} did not accept this login.`);
      return status;
    },
    onSuccess: ({ message }) => onConnected(message),
  });

  return (
    <ServiceForm
      service={service}
      error={save.error}
      onCancel={onCancel}
      action={(
        <Button
          appearance="primary"
          disabled={save.isPending || fields.some(({ key, required }) => required && !values[key]?.trim())}
          onClick={() => save.mutate()}
        >
          {save.isPending ? "Checking…" : "Connect"}
        </Button>
      )}
    >
      {setupIntro ? <Text>{setupIntro}</Text> : null}
      {setupInstructions.length > 0 ? (
        <ol className={styles.steps}>{setupInstructions.map((step) => <li key={step}>{step}</li>)}</ol>
      ) : null}
      {fields.map(({ key, label, required, secret, multiline, helpText }) => {
        const change = (_: unknown, data: { value: string }) => setValues((current) => ({ ...current, [key]: data.value }));
        return (
          <Field key={key} label={label} required={required} hint={helpText}>
            {multiline ? (
              <Textarea
                className={secret ? styles.masked : undefined}
                resize="vertical"
                value={values[key] ?? ""}
                disabled={save.isPending}
                onChange={change}
              />
            ) : (
              <Input
                type={secret ? "password" : "text"}
                autoComplete="off"
                value={values[key] ?? ""}
                disabled={save.isPending}
                onChange={change}
              />
            )}
          </Field>
        );
      })}
    </ServiceForm>
  );
}

function useRefreshServices() {
  const queryClient = useQueryClient();
  return () => {
    for (const queryKey of [["streamingProviders"], ["providerAuthStatus"], ["provider-auth-health"]]) {
      void queryClient.invalidateQueries({ queryKey });
    }
  };
}

/**
 * Apple Music has two logins: a cookie for the catalogue, and the Apple ID for
 * the program that decrypts lossless music. The Apple ID is passed on, never stored.
 */
function AppleMusicLogin({ service, onCancel, onConnected }: ServiceProps) {
  const styles = useStyles();
  const refreshServices = useRefreshServices();
  const [token, setToken] = useState("");
  const [appleId, setAppleId] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [signingIn, setSigningIn] = useState(false);
  const withAppleId = Boolean(appleId.trim() && password.trim());

  const save = useMutation({
    mutationFn: async () => {
      if (token.trim()) {
        await api.saveProviderCredentials(service.id, { developerToken: "", mediaUserToken: token.trim(), storefront: "" });
        refreshServices();
      }
      if (withAppleId) await api.runAppleWrapperLogin(appleId.trim(), password.trim());
    },
    onSuccess: () => {
      setPassword("");
      if (withAppleId) setSigningIn(true);
      else onConnected("The catalogue and your playlists are available.");
    },
  });
  const { data: login } = useQuery({
    queryKey: ["apple-music-login", save.submittedAt],
    queryFn: async () => {
      const answer = await api.getAppleWrapperStatus();
      if (answer.status === "success") onConnected("Lossless music and Dolby Atmos are available too.");
      if (answer.status === "failed") setSigningIn(false);
      return answer;
    },
    enabled: signingIn,
    refetchInterval: ({ state }) => state.data?.status === "success" ? false : 2000,
    refetchIntervalInBackground: true,
    retry: false,
    gcTime: 0,
  });
  const sendCode = useMutation({
    mutationFn: () => api.submitAppleWrapper2fa(code.trim()),
    onSuccess: () => setCode(""),
  });

  if (signingIn) {
    const asksCode = login?.status === "waiting_for_2fa";
    return (
      <ServiceForm
        service={service}
        error={sendCode.error}
        onCancel={onCancel}
        action={asksCode ? (
          <Button appearance="primary" disabled={sendCode.isPending || code.trim().length !== 6} onClick={() => sendCode.mutate()}>
            Send code
          </Button>
        ) : null}
      >
        {asksCode ? (
          <Field label="Verification code" hint="The six digits on your Apple device.">
            <Input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(_, data) => setCode(data.value)} />
          </Field>
        ) : (
          <Spinner size="tiny" label={login?.message || "Signing in with Apple…"} />
        )}
      </ServiceForm>
    );
  }

  const halfAppleId = Boolean(appleId.trim()) !== Boolean(password.trim());
  const failed = login?.status === "failed" ? new Error(login.message || "Apple did not accept this Apple ID.") : null;
  return (
    <ServiceForm
      service={service}
      error={save.error ?? (save.isPending ? null : failed)}
      onCancel={onCancel}
      action={(
        <Button appearance="primary" disabled={save.isPending || halfAppleId || !(token.trim() || withAppleId)} onClick={() => save.mutate()}>
          {save.isPending ? "Checking…" : "Connect"}
        </Button>
      )}
    >
      <ol className={styles.steps}>
        <li>
          Sign in at <Link href="https://music.apple.com" target="_blank" rel="noopener noreferrer" inline>music.apple.com</Link> and
          press F12 to open the developer tools.
        </li>
        <li>Choose Application (Storage in Firefox), then Cookies.</li>
        <li>Copy the value of media-user-token and paste it below.</li>
      </ol>
      <Field
        label="Media user token"
        required={!service.authenticated}
        hint={service.authenticated ? "Leave it empty to keep the one you have." : undefined}
      >
        <Input type="password" autoComplete="off" value={token} disabled={save.isPending} onChange={(_, data) => setToken(data.value)} />
      </Field>
      <Text>Your Apple ID is only needed for lossless music, Dolby Atmos and music videos. Discogenius does not store it.</Text>
      <Field label="Apple ID">
        <Input type="email" autoComplete="off" value={appleId} disabled={save.isPending} onChange={(_, data) => setAppleId(data.value)} />
      </Field>
      <Field label="Password">
        <Input type="password" autoComplete="off" value={password} disabled={save.isPending} onChange={(_, data) => setPassword(data.value)} />
      </Field>
    </ServiceForm>
  );
}

function ServiceLogin(props: ServiceProps) {
  if (props.service.id === "apple-music") return <AppleMusicLogin {...props} />;
  if (props.service.manifest?.auth.kind === "oauth-device") return <DeviceLogin {...props} />;
  return <CredentialForm {...props} />;
}

/** Connects a streaming service or renews its login. `serviceId` null is closed, "" is the choice between them. */
export function ConnectServiceDialog({ services, serviceId, onChoose, onClose }: {
  services: StreamingProviderStatus[];
  serviceId: string | null;
  onChoose: (serviceId: string) => void;
  onClose: () => void;
}) {
  const styles = useStyles();
  const refreshServices = useRefreshServices();
  const { toast } = useToast();
  // The surface stays for a moment while it closes, with what it showed.
  const [shownId, setShownId] = useState(serviceId);
  if (serviceId !== null && serviceId !== shownId) setShownId(serviceId);
  const service = services.find(({ id }) => id === shownId);

  const connected = (message?: string | null) => {
    refreshServices();
    toast({ title: `${service?.name} connected`, description: message ?? undefined });
    onClose();
  };

  return (
    <Dialog
      open={serviceId !== null}
      // A click beside it comes easily when you return from copying a login, and would lose what you pasted.
      onOpenChange={(_, data) => { if (!data.open && data.type !== "backdropClick") onClose(); }}
    >
      <DialogSurface>
        {service ? (
          <ServiceLogin key={service.id} service={service} onCancel={onClose} onConnected={connected} />
        ) : (
          <DialogBody>
            <DialogTitle>Connect a streaming service</DialogTitle>
            <DialogContent className={styles.services}>
              {services.filter(({ management }) => management.canAuthenticate).map(({ id, name, authenticated }) => (
                <Button key={id} size="large" className={styles.service} icon={<ProviderMark provider={id} size={28} />} onClick={() => onChoose(id)}>
                  <span className={styles.serviceName}>{name}</span>
                  {authenticated ? <Badge appearance="tint" color="success">Connected</Badge> : null}
                </Button>
              ))}
            </DialogContent>
            <DialogActions>
              <Button appearance="secondary" onClick={onClose}>Cancel</Button>
            </DialogActions>
          </DialogBody>
        )}
      </DialogSurface>
    </Dialog>
  );
}
