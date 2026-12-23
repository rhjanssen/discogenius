import { useConfigQuery } from "@/hooks/useConfigQuery";
import { api } from "@/services/api";

export const useCurationConfig = () => useConfigQuery({
  queryKey: ["curationConfig"],
  load: () => api.getCurationConfig(),
  save: (updates) => api.updateCurationConfig(updates),
  errorTitle: "Couldn't save filter settings",
});
