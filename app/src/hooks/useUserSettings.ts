import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/services/api";
import { useToast } from "@/hooks/useToast";
import type {
  LibraryPathKey,
  MetadataConfigContract as MetadataSettings,
  NamingConfigContract as NamingSettings,
  PathConfigContract,
  PathSettingsContract as PathSettings,
  QualityConfigContract as QualitySettings,
} from "@contracts/config";
import { LIBRARY_PATH_KEYS } from "@contracts/config";

type UserSettings = {
  quality: QualitySettings;
  metadata: MetadataSettings;
  path: PathSettings;
  naming: NamingSettings;
};

const USER_SETTINGS_QUERY_KEY = ["userSettings"] as const;

async function loadUserSettings(): Promise<UserSettings> {
  const [quality, metadata, path, naming] = await Promise.all([
    api.getQualityConfig(),
    api.getMetadataConfig(),
    api.getPathConfig(),
    api.getNamingConfig(),
  ]);
  return { quality, metadata, path, naming };
}

export const useUserSettings = () => {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const settingsQuery = useQuery({
    queryKey: USER_SETTINGS_QUERY_KEY,
    queryFn: loadUserSettings,
    staleTime: Infinity,
  });
  const settings = settingsQuery.data ?? null;
  const [pathErrors, setPathErrors] = useState<Partial<Record<LibraryPathKey, string>>>({});
  // Saves compose on the latest requested templates, so two fields committed
  // back to back do not overwrite each other with a stale render's state.
  const namingRequestRef = useRef<NamingSettings | null>(null);
  if (settings && !namingRequestRef.current) {
    namingRequestRef.current = settings.naming;
  }

  const patchSettings = <K extends keyof UserSettings>(section: K, updates: Partial<UserSettings[K]>) => {
    queryClient.setQueryData<UserSettings>(USER_SETTINGS_QUERY_KEY, (current) => current
      ? { ...current, [section]: { ...current[section], ...updates } }
      : current);
  };

  const showSaveError = (error: unknown) => {
    toast({
      variant: "destructive",
      title: "Error saving settings",
      description: error instanceof Error ? error.message : String(error),
    });
  };

  const updateQualitySettings = async (updates: Partial<QualitySettings>) => {
    if (!settings) return;
    try {
      await api.updateQualityConfig({ ...settings.quality, ...updates });
      patchSettings("quality", updates);
      toast({ title: "Settings saved", description: "Quality settings updated." });
    } catch (error) {
      showSaveError(error);
    }
  };

  const updateMetadataSettings = async (updates: Partial<MetadataSettings>) => {
    if (!settings) return;
    try {
      await api.updateMetadataConfig({ ...settings.metadata, ...updates });
      patchSettings("metadata", updates);
      toast({ title: "Settings saved", description: "Metadata settings updated." });
    } catch (error) {
      showSaveError(error);
    }
  };

  // A refused library path is reported on its own field instead of a toast.
  const updatePathSettings = async (updates: Partial<PathConfigContract>) => {
    if (!settings) return;
    const pathKeys = LIBRARY_PATH_KEYS.filter((key) => updates[key] !== undefined);
    try {
      await api.updatePathConfig(updates);
      patchSettings("path", updates);
      setPathErrors((current) => {
        const next = { ...current };
        for (const key of pathKeys) delete next[key];
        return next;
      });
      toast({ title: "Settings saved", description: "Library paths updated." });
    } catch (error) {
      if (pathKeys.length === 1) {
        const message = error instanceof Error ? error.message : String(error);
        setPathErrors((current) => ({ ...current, [pathKeys[0]]: message }));
      } else {
        showSaveError(error);
      }
    }
  };

  const updateNamingSettings = async (updates: Partial<NamingSettings>) => {
    const base = namingRequestRef.current;
    if (!base) return;

    const next = { ...base, ...updates };
    namingRequestRef.current = next;
    try {
      await api.updateNamingConfig(next);
      patchSettings("naming", updates);
    } catch (error) {
      if (namingRequestRef.current === next) {
        namingRequestRef.current = base;
      }
      toast({
        variant: "destructive",
        title: "Naming not saved",
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return {
    qualitySettings: settings?.quality ?? null,
    metadataSettings: settings?.metadata ?? null,
    pathSettings: settings?.path ?? null,
    pathErrors,
    namingSettings: settings?.naming ?? null,
    loading: settingsQuery.isLoading,
    offline: settingsQuery.isPending && settingsQuery.fetchStatus === "paused",
    loadError: settingsQuery.error,
    updateQualitySettings,
    updateMetadataSettings,
    updatePathSettings,
    updateNamingSettings,
    reload: () => settingsQuery.refetch(),
  };
};
