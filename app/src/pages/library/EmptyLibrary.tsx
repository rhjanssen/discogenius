import { useState } from "react";
import { Button, Text, Title2, makeStyles, tokens } from "@fluentui/react-components";
import { useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsRow } from "@/components/settings/SettingsRow";
import { ImportArtistsModal } from "@/components/ui/ImportArtistsModal";
import { useCurationConfig } from "@/hooks/useCurationConfig";
import { useUserSettings } from "@/hooks/useUserSettings";
import { QUALITIES, RELEASE_TYPES, SPECIAL_TYPES } from "@/pages/settings/settingsOptions";
import { api } from "@/services/api";
import { dispatchOpenSearch } from "@/utils/appEvents";
import { ScanLibraryButton } from "./LibraryTaskItems";

const useStyles = makeStyles({
  root: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalXL,
    width: "100%",
    maxWidth: "720px",
    marginInline: "auto",
    paddingBlock: tokens.spacingVerticalXXL,
  },
  text: { display: "flex", flexDirection: "column", gap: tokens.spacingVerticalXS },
  title: { margin: 0 },
  description: { color: tokens.colorNeutralForeground2 },
  actions: { display: "flex", flexWrap: "wrap", gap: tokens.spacingHorizontalS },
});

/** The first start: what is worth checking before music is added, and the ways to add it. */
export function EmptyLibrary({ onImported }: { onImported: () => void }) {
  const styles = useStyles();
  const navigate = useNavigate();
  const [importing, setImporting] = useState(false);
  const { pathSettings, qualitySettings } = useUserSettings();
  const curation = useCurationConfig().data;
  const { data: services } = useQuery({ queryKey: ["streamingProviders"], queryFn: () => api.getStreamingProviders() });

  const connected = services?.providers.filter((service) => service.authenticated);
  const canImport = connected?.some((service) => service.management?.canImportArtists || service.capabilities.followedArtists);
  const kept = curation && [
    ...RELEASE_TYPES.filter(({ key }) => curation[key] !== false),
    ...SPECIAL_TYPES.filter(({ key }) => curation[key] === true),
  ].map(({ title }) => title);
  const quality = QUALITIES.find(({ value }) => value === qualitySettings?.audio_quality);

  const steps = [
    { title: "Music folder", value: pathSettings?.music_path, section: "media-management", action: "Change" },
    {
      title: "Streaming service",
      value: connected && (connected.length > 0
        ? connected.map(({ name }) => name).join(", ")
        : "None connected. You need one to download music, not to organise what you have."),
      section: "streaming-providers",
      action: connected?.length === 0 ? "Connect" : "Change",
    },
    { title: "Audio quality", value: quality && `${quality.label}. ${quality.description}`, section: "audio-quality", action: "Change" },
    { title: "Releases to keep", value: kept && (kept.join(", ") || "None"), section: "curation", action: "Change" },
  ];

  return (
    <div className={styles.root}>
      <div className={styles.text}>
        <Title2 as="h2" className={styles.title}>Your library is empty</Title2>
        <Text className={styles.description}>Check these settings, then add your first artist.</Text>
      </div>
      <SettingsCard>
        {steps.map((step) => (
          <SettingsRow key={step.section} title={step.title} description={step.value ?? "…"}>
            <Button
              appearance={step.action === "Connect" ? "primary" : undefined}
              aria-label={`${step.action} ${step.title.toLowerCase()}`}
              onClick={() => navigate(`/settings/${step.section}`)}
            >
              {step.action}
            </Button>
          </SettingsRow>
        ))}
      </SettingsCard>
      <div className={styles.text}>
        <div className={styles.actions}>
          <Button appearance={connected?.length === 0 ? undefined : "primary"} onClick={dispatchOpenSearch}>Add an artist</Button>
          {canImport ? <Button onClick={() => setImporting(true)}>Import artists you follow</Button> : null}
          <ScanLibraryButton />
        </div>
        <Text size={200} className={styles.description}>A scan finds the albums in your music folder and gives them your folder names and tags. What it does not recognise stays as it is.</Text>
      </div>
      <ImportArtistsModal open={importing} onClose={() => setImporting(false)} onImported={onImported} />
    </div>
  );
}
