import { SpinButton, makeStyles } from "@fluentui/react-components";
import { useQueryClient } from "@tanstack/react-query";
import {
  BACKUP_RETENTION_COUNT_DEFAULT,
  BACKUP_RETENTION_COUNT_MAX,
  BACKUP_RETENTION_COUNT_MIN,
  BACKUP_RETENTION_DAYS_DEFAULT,
  BACKUP_RETENTION_DAYS_MAX,
  BACKUP_RETENTION_DAYS_MIN,
  type BackupConfigContract,
} from "@contracts/config";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsGroup, SettingsRow } from "@/components/settings/SettingsRow";
import { useConfigQuery } from "@/hooks/useConfigQuery";
import { api } from "@/services/api";

const useStyles = makeStyles({
  numberInput: { width: "108px" },
});

function parseWholeNumber(
  value: number | null | undefined,
  displayValue: string | undefined,
  min: number,
  max: number,
): number | null {
  const next = value ?? Number(displayValue?.trim() || NaN);
  return Number.isInteger(next) && next >= min && next <= max ? next : null;
}

export function BackupRetentionSettings() {
  const styles = useStyles();
  const queryClient = useQueryClient();
  const backupConfig = useConfigQuery<BackupConfigContract>({
    queryKey: ["backupConfig"],
    load: () => api.getBackupConfig(),
    save: async (updates) => {
      await api.updateBackupConfig(updates);
      await queryClient.invalidateQueries({ queryKey: ["backups"] });
    },
    errorTitle: "Couldn't save backup retention settings",
  });

  if (!backupConfig.data) return null;

  const retentionCount = backupConfig.data.retention_count ?? BACKUP_RETENTION_COUNT_DEFAULT;
  const retentionDays = backupConfig.data.retention_days ?? BACKUP_RETENTION_DAYS_DEFAULT;

  return (
    <SettingsGroup
      title="Retention"
      description="Applied when the next healthy backup finishes. The newest backup and any backup queued for restore are always kept."
    >
      <SettingsCard>
        <SettingsRow
          title="Backups to keep"
          description="Maximum number of completed backups kept on disk."
        >
          <SpinButton
            className={styles.numberInput}
            aria-label="Backups to keep"
            min={BACKUP_RETENTION_COUNT_MIN}
            max={BACKUP_RETENTION_COUNT_MAX}
            value={retentionCount}
            onChange={(_, data) => {
              const next = parseWholeNumber(
                data.value,
                data.displayValue,
                BACKUP_RETENTION_COUNT_MIN,
                BACKUP_RETENTION_COUNT_MAX,
              );
              if (next !== null) void backupConfig.update({ retention_count: next });
            }}
          />
        </SettingsRow>
        <SettingsRow
          title="Maximum backup age (days)"
          description="Delete older backups after a new backup completes. Set to 0 to limit by count only."
        >
          <SpinButton
            className={styles.numberInput}
            aria-label="Maximum backup age (days)"
            min={BACKUP_RETENTION_DAYS_MIN}
            max={BACKUP_RETENTION_DAYS_MAX}
            value={retentionDays}
            onChange={(_, data) => {
              const next = parseWholeNumber(
                data.value,
                data.displayValue,
                BACKUP_RETENTION_DAYS_MIN,
                BACKUP_RETENTION_DAYS_MAX,
              );
              if (next !== null) void backupConfig.update({ retention_days: next });
            }}
          />
        </SettingsRow>
      </SettingsCard>
    </SettingsGroup>
  );
}
