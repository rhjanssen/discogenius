import { Button } from "@fluentui/react-components";
import { useNavigate } from "react-router-dom";
import { EmptyState } from "@/components/ui/ContentState";

export function NotFoundState({ title, description }: { title: string; description: string }) {
  const navigate = useNavigate();
  return (
    <EmptyState
      title={title}
      description={description}
      minHeight="320px"
      actions={<Button appearance="primary" onClick={() => navigate("/")}>Back to Library</Button>}
    />
  );
}
