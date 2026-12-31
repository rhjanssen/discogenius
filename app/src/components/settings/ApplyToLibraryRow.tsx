import { useState } from "react";
import { Button, Spinner } from "@fluentui/react-components";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { SettingsRow } from "@/components/settings/SettingsRow";
import { useQueuedAction } from "@/hooks/useQueuedAction";

/** New settings count for new files; this applies them to the files that are there already. */
export function ApplyToLibraryRow({ title, description, action, warning, disabled = false, run }: {
  title: string;
  description: string;
  action: string;
  warning: string;
  disabled?: boolean;
  run: () => Promise<unknown>;
}) {
  const [asking, setAsking] = useState(false);
  const queued = useQueuedAction({
    queued: { title: `${action} queued`, description: "Follow it under Tasks." },
    failed: `${action} could not start`,
  });
  return (
    <SettingsRow title={title} description={description}>
      <Button
        icon={queued.running ? <Spinner size="tiny" /> : undefined}
        disabledFocusable={queued.running || disabled}
        onClick={() => setAsking(true)}
      >
        {action}
      </Button>
      <ConfirmDialog
        open={asking}
        title={`${action}?`}
        confirm={{ children: action }}
        onCancel={() => setAsking(false)}
        onConfirm={() => {
          setAsking(false);
          void queued.run(run);
        }}
      >
        {warning}
      </ConfirmDialog>
    </SettingsRow>
  );
}
