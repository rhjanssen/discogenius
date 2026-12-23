import { useEffect, useRef, useState, type MouseEvent } from "react";
import {
  Button,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Text,
  makeStyles,
  tokens,
} from "@fluentui/react-components";
import { ArrowClockwise20Regular, PlugConnected20Regular, Warning20Filled } from "@fluentui/react-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { breakpointMedia } from "@/hooks/useBreakpoint";
import { useGlobalEvents } from "@/hooks/useGlobalEvents";
import { useToast } from "@/hooks/useToast";
import { api } from "@/services/api";
import { formatSourceProviderLabel } from "@/utils/sourceProvider";

const QUERY_KEY = ["provider-auth-health"] as const;

const useStyles = makeStyles({
  trigger: {
    flexShrink: 0,
    [breakpointMedia.compactOnly]: { minWidth: "32px", paddingLeft: tokens.spacingHorizontalNone, paddingRight: tokens.spacingHorizontalNone },
  },
  warning: { color: tokens.colorStatusWarningForeground3 },
  triggerLabel: {
    whiteSpace: "nowrap",
    [breakpointMedia.compactOnly]: { display: "none" },
  },
  surface: { display: "flex", flexDirection: "column", rowGap: tokens.spacingVerticalL, width: "320px", maxWidth: "calc(100vw - 32px)", boxSizing: "border-box" },
  provider: { display: "flex", flexDirection: "column", rowGap: tokens.spacingVerticalXS },
  actions: { display: "flex", columnGap: tokens.spacingHorizontalS, marginTop: tokens.spacingVerticalS },
});

function waitingText(label: string, held: number): string {
  if (held === 1) return `1 album is waiting for ${label} to reconnect.`;
  if (held > 1) return `${held.toLocaleString("en-US")} albums are waiting for ${label} to reconnect.`;
  return `Downloads via ${label} are waiting for ${label} to reconnect.`;
}

const labelOf = (provider: string) => formatSourceProviderLabel(provider) ?? provider;

/**
 * Streaming services that need a new sign-in: one button in the app bar, with
 * what is waiting and the way to fix it behind it. A change is announced once
 * by a toast, so the button never has to push a page aside.
 */
export function ProviderAuthNotice() {
  const styles = useStyles();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const lastEvent = useGlobalEvents(["provider.auth.changed"]);
  const seenEvent = useRef<typeof lastEvent>(null);
  const [open, setOpen] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const { data } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => api.getProviderAuthHealth(),
    refetchInterval: 60_000,
  });

  useEffect(() => {
    if (!lastEvent || seenEvent.current === lastEvent) return;
    seenEvent.current = lastEvent;
    void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    const payload = lastEvent.data ?? {};
    const label = labelOf(typeof payload.provider === "string" ? payload.provider : "");
    const held = Number(payload.held ?? 0);
    if (payload.status === "needs_reauth") {
      toast({
        title: typeof payload.banner === "string" && payload.banner ? payload.banner : `Reconnect ${label}`,
        description: waitingText(label, Number.isFinite(held) ? held : 0),
        variant: "destructive",
      });
      return;
    }
    if (payload.status === "ok") {
      toast({ title: `${label} reconnected`, description: "Waiting albums will resume.", variant: "warning" });
    }
  }, [lastEvent, queryClient, toast]);

  const items = (data?.providers ?? []).flatMap(({ provider, status, banner, href, held }) => (
    status === "needs_reauth" && banner && href ? [{ provider, label: labelOf(provider), banner, href, held }] : []
  ));
  if (items.length === 0) {
    // Resolved: the next sign-in problem starts as a closed notice.
    if (open) setOpen(false);
    return null;
  }

  const retry = () => {
    if (retrying) return;
    setRetrying(true);
    void api.retryAuthFailedAlbums()
      .then((result) => {
        toast({
          title: result.requeued === 1 ? "1 album returned to queue" : `${result.requeued} albums returned to queue`,
          variant: "warning",
        });
        void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
      })
      .catch((error: unknown) => {
        toast({
          title: "Retry failed",
          description: error instanceof Error ? error.message : "The queue was not updated.",
          variant: "destructive",
        });
      })
      .finally(() => setRetrying(false));
  };

  const openReconnect = (href: string) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    setOpen(false);
    navigate(href);
  };

  const summary = items.length === 1 ? items[0].banner : `${items.length} services need a sign-in`;
  return (
    <Popover open={open} onOpenChange={(_, state) => setOpen(state.open)} positioning="below-end" trapFocus>
      <PopoverTrigger disableButtonEnhancement>
        <Button appearance="subtle" aria-label={summary} className={styles.trigger} icon={<Warning20Filled className={styles.warning} />}>
          <span className={styles.triggerLabel}>{summary}</span>
        </Button>
      </PopoverTrigger>
      <PopoverSurface aria-label="Streaming services that need a sign-in" className={styles.surface}>
        {items.map((item) => (
          <div key={item.provider} className={styles.provider}>
            <Text weight="semibold">{item.banner}</Text>
            <Text>{waitingText(item.label, item.held)}</Text>
            <div className={styles.actions}>
              <Button as="a" href={item.href} onClick={openReconnect(item.href)} appearance="primary" icon={<PlugConnected20Regular />}>
                Reconnect
              </Button>
              <Button icon={<ArrowClockwise20Regular />} onClick={retry} disabledFocusable={retrying}>
                {retrying ? "Retrying…" : "Try again"}
              </Button>
            </div>
          </div>
        ))}
      </PopoverSurface>
    </Popover>
  );
}
