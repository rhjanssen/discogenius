import { useSyncExternalStore } from "react";
import { MessageBar, MessageBarBody, MessageBarTitle } from "@fluentui/react-components";
import { onlineManager } from "@tanstack/react-query";

const subscribe = (onChange: () => void) => onlineManager.subscribe(onChange);
const isOnline = () => onlineManager.isOnline();

/** TanStack Query pauses fetches while offline and resumes them on reconnect; this says so. */
export function OfflineNotice() {
  const online = useSyncExternalStore(subscribe, isOnline);
  if (online) return null;
  return (
    <MessageBar intent="warning" role="status" data-testid="offline-notice">
      <MessageBarBody>
        <MessageBarTitle>You're offline</MessageBarTitle>
        Anything still loading waits for the connection and refreshes when it returns.
      </MessageBarBody>
    </MessageBar>
  );
}
