import { Button, MessageBar, MessageBarActions, MessageBarBody, MessageBarTitle } from "@fluentui/react-components";
import { useNavigate } from "react-router-dom";
import { useNoServiceConnected } from "@/hooks/useNoServiceConnected";

/** For the pages where nothing can happen without a streaming service. */
export function NoServiceNotice() {
  const navigate = useNavigate();
  if (!useNoServiceConnected()) return null;
  return (
    <MessageBar intent="info" layout="multiline">
      <MessageBarBody>
        <MessageBarTitle>No streaming service connected</MessageBarTitle>
        Connect one to see what it has and to download it.
      </MessageBarBody>
      <MessageBarActions>
        <Button size="small" onClick={() => navigate("/settings/streaming-providers")}>Connect a service</Button>
      </MessageBarActions>
    </MessageBar>
  );
}
