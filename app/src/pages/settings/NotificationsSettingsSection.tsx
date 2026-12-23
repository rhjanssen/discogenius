import { useRef } from "react";
import { Button, Field, Select, Spinner, Switch, Text, makeStyles, tokens } from "@fluentui/react-components";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { NotificationsConfigContract, NotificationsConfigUpdateContract, PushService } from "@contracts/config";
import { SavedField } from "@/components/settings/SavedField";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { ErrorState } from "@/components/ui/ContentState";
import { useToast } from "@/hooks/useToast";
import { api } from "@/services/api";

const QUERY_KEY = ["notificationsConfig"];

const SERVICES: Record<PushService, { name: string; address: string; hint: string; token?: string }> = {
    ntfy: {
        name: "ntfy",
        address: "https://ntfy.sh/your-topic",
        hint: "The server and your topic. On ntfy.sh anyone who knows the topic can read it, so choose one that is hard to guess.",
        token: "Access token (only when the topic asks for one)",
    },
    gotify: { name: "Gotify", address: "http://192.168.1.10:8070", hint: "The address of your Gotify server.", token: "Application token" },
    apprise: { name: "Apprise", address: "http://192.168.1.10:8000/notify/discogenius", hint: "The notify address of your Apprise server, with the key." },
};

const useStyles = makeStyles({
    enable: { width: "100%", justifyContent: "space-between" },
    description: { display: "block", color: tokens.colorNeutralForeground2 },
    fields: {
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalM,
        padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalM} ${tokens.spacingVerticalM}`,
        borderTop: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    },
    test: { justifyItems: "start" },
});

export function NotificationsSettingsSection() {
    const styles = useStyles();
    const { toast } = useToast();
    const queryClient = useQueryClient();
    const { data: config, isError, refetch } = useQuery({ queryKey: QUERY_KEY, queryFn: () => api.getNotificationsConfig() });
    const saving = useRef<Promise<void>>();

    const send = useMutation({
        // Clicking the button also leaves, and so saves, the field someone was typing in.
        mutationFn: async () => {
            await saving.current;
            const { error } = await api.testNotifications();
            if (error) throw new Error(error);
        },
    });

    const save = (updates: NotificationsConfigUpdateContract) => {
        send.reset();
        queryClient.setQueryData<NotificationsConfigContract>(QUERY_KEY, (current) => {
            const { token, ...visible } = updates;
            return current && { ...current, ...visible, token_configured: token === undefined ? current.token_configured : token !== "" };
        });
        // One after the other: the address someone just typed must not arrive after the change of service that clears it.
        const saved = (saving.current ?? Promise.resolve()).then(async () => {
            try {
                await api.updateNotificationsConfig(updates);
            } catch (error) {
                toast({
                    title: "Notification settings not saved",
                    description: error instanceof Error ? error.message : undefined,
                    variant: "destructive",
                });
            }
            if (saving.current === saved) await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
        });
        saving.current = saved;
    };
    const service = SERVICES[config?.service ?? "ntfy"];

    return (
        <SettingsSection id="notifications" title="Notifications" description="Messages on your phone or computer, through ntfy, Gotify or Apprise.">
            {isError ? (
                <ErrorState title="Notification settings unavailable" actions={<Button onClick={() => void refetch()}>Retry</Button>} />
            ) : config ? (
                <SettingsCard>
                    <Switch
                        className={styles.enable}
                        labelPosition="before"
                        checked={config.enabled}
                        onChange={(_, data) => save({ enabled: data.checked })}
                        label={(
                            <>
                                <Text weight="semibold">Send messages</Text>
                                <Text size={200} className={styles.description}>When a streaming service needs you to sign in again, and every week what was added. The weekly summary has its own schedule under Tasks.</Text>
                            </>
                        )}
                    />
                    {config.enabled ? (
                        <div className={styles.fields}>
                            <Field label="Service">
                                {/* An address and token belong to one service. */}
                                <Select value={config.service} onChange={(_, data) => save({ service: data.value as PushService, url: "", token: "" })}>
                                    {Object.entries(SERVICES).map(([id, { name }]) => <option key={id} value={id}>{name}</option>)}
                                </Select>
                            </Field>
                            <SavedField
                                label="Address"
                                hint={service.hint}
                                value={config.url}
                                placeholder={service.address}
                                onSave={(url) => save({ url })}
                            />
                            {service.token ? (
                                <SavedField
                                    secret
                                    label={service.token}
                                    value=""
                                    placeholder={config.token_configured ? "Saved. Type to replace it" : undefined}
                                    onSave={(token) => save({ token })}
                                />
                            ) : null}
                            <Field
                                className={styles.test}
                                validationState={send.isError ? "error" : send.isSuccess ? "success" : "none"}
                                validationMessage={send.isError ? `The message was not sent: ${send.error.message}.` : send.isSuccess ? "Message sent." : undefined}
                            >
                                <Button
                                    disabledFocusable={!config.url || send.isPending}
                                    icon={send.isPending ? <Spinner size="tiny" /> : undefined}
                                    onClick={() => send.mutate()}
                                >
                                    Send a test message
                                </Button>
                            </Field>
                        </div>
                    ) : null}
                </SettingsCard>
            ) : null}
        </SettingsSection>
    );
}
