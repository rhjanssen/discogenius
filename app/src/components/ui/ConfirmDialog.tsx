import type { ComponentProps, ReactNode } from "react";
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
} from "@fluentui/react-components";

/** One question with Cancel and one action. It cannot be dismissed while that action runs. */
export function ConfirmDialog({ open, title, confirm, busy = false, onCancel, onConfirm, children }: {
  open: boolean;
  title: ReactNode;
  confirm: Pick<ComponentProps<typeof Button>, "children" | "className" | "icon">;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  children: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={(_, data) => { if (!data.open && !busy) onCancel(); }}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>{title}</DialogTitle>
          <DialogContent>{children}</DialogContent>
          <DialogActions>
            <Button appearance="secondary" disabled={busy} onClick={onCancel}>Cancel</Button>
            <Button appearance="primary" disabled={busy} onClick={onConfirm} {...confirm} />
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
