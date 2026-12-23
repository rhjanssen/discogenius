import { useQuery } from "@tanstack/react-query";
import { api } from "@/services/api";

/** True once the server has said that none of the streaming services has a login. */
export function useNoServiceConnected(): boolean {
  const { data } = useQuery({
    queryKey: ["providerAuthStatus"],
    queryFn: () => api.getAuthStatus(),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: 1,
  });
  // An expired login is another message, with its own button in the app bar.
  return data !== undefined && !data.connected && !data.refreshTokenExpired && !data.tokenExpired;
}
