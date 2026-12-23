import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/useToast";

/** One settings group of the server: read it, and save part of it. The control shows the new value at once. */
export function useConfigQuery<T extends object>({ queryKey, load, save, errorTitle }: {
  queryKey: readonly string[];
  load: () => Promise<T>;
  save: (updates: Partial<T>) => Promise<unknown>;
  errorTitle: string;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const query = useQuery({ queryKey, queryFn: load });

  /** Shows a value without saving it, such as text that is still being typed. */
  const edit = (updates: Partial<T>) => {
    queryClient.setQueryData<T>(queryKey, (current) => (current ? { ...current, ...updates } : current));
  };

  const update = async (updates: Partial<T>): Promise<boolean> => {
    edit(updates);
    try {
      await save(updates);
      return true;
    } catch (error) {
      await queryClient.invalidateQueries({ queryKey });
      toast({
        title: errorTitle,
        description: error instanceof Error && error.message ? error.message : "Try again in a moment.",
        variant: "destructive",
      });
      return false;
    }
  };

  return { ...query, edit, update };
}
