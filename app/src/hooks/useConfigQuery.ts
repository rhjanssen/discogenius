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

  const update = async (updates: Partial<T>): Promise<boolean> => {
    // A read that started before this save would bring the old value back.
    void queryClient.cancelQueries({ queryKey });
    const before = queryClient.getQueryData<T>(queryKey);
    queryClient.setQueryData<T>(queryKey, (current) => (current ? { ...current, ...updates } : current));
    try {
      await save(updates);
      return true;
    } catch (error) {
      // Put back what this save changed, except where a later one already changed it again.
      queryClient.setQueryData<T>(queryKey, (current) => (current && before ? Object.fromEntries(
        Object.entries(current).map(([key, value]) => [key, value === updates[key as keyof T] ? before[key as keyof T] : value]),
      ) as T : current));
      void queryClient.invalidateQueries({ queryKey });
      toast({
        title: errorTitle,
        description: error instanceof Error && error.message ? error.message : "Try again in a moment.",
        variant: "destructive",
      });
      return false;
    }
  };

  return { ...query, update };
}
