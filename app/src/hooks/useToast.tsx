import {
  useToastController,
  Toast,
  ToastTitle,
  ToastBody,
  ToastIntent,
} from "@fluentui/react-components";
import * as React from "react";
import { TOASTER_ID } from "@/components/ui/toaster";

interface ToastOptions {
  title?: string;
  description?: string;
  variant?: "default" | "info" | "destructive" | "warning";
  action?: React.ReactNode;
}

function mapVariantToIntent(variant?: string): ToastIntent {
  if (variant === "destructive") return "error";
  if (variant === "warning") return "warning";
  return "info";
}

export function useToast() {
  const { dispatchToast } = useToastController(TOASTER_ID);

  const toast = React.useCallback((options: ToastOptions) => {
    // The page itself shows what succeeded. What it cannot show, a search or a problem, gets a message.
    if (!options.variant || options.variant === "default") return;

    const intent = mapVariantToIntent(options.variant);
    dispatchToast(
      <Toast>
        {options.title && <ToastTitle>{options.title}</ToastTitle>}
        {options.description && <ToastBody>{options.description}</ToastBody>}
      </Toast>,
      { intent, timeout: options.variant === "warning" ? 10000 : 5000 }
    );
  }, [dispatchToast]);

  return { toast, toasts: [] };
}
