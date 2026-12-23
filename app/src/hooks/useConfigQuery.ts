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
    // A read that started before this save would bring the old value back.
    void queryClient.cancelQueries({ queryKey });
    const before = queryClient.getQueryData<T>(queryKey);
    edit(updates);
    try {
      await save(updates);
      return true;
    } catch (error) {
      if (before) edit(Object.fromEntries(Object.keys(updates).map((key) => [key, before[key as keyof T]])) as Partial<T>);
      void queryClient.invalidateQueries({ queryKey });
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
