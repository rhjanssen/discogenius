import { useState } from "react";
import { useToast } from "@/hooks/useToast";
import { dispatchActivityRefresh } from "@/utils/appEvents";

/** Queues work on the server from a button, and says how that went. */
export function useQueuedAction({ queued, failed }: { queued: { title: string; description: string }; failed: string }) {
  const { toast } = useToast();
  const [running, setRunning] = useState(false);
  const run = async (action: () => Promise<unknown>) => {
    setRunning(true);
    try {
      await action();
      dispatchActivityRefresh();
      toast(queued);
    } catch (error) {
      toast({
        title: failed,
        description: error instanceof Error && error.message ? error.message : "Try again in a moment.",
        variant: "destructive",
      });
    } finally {
      setRunning(false);
    }
  };
  return { running, run };
}
