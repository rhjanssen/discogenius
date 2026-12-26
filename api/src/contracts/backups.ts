export interface BackupContract {
  name: string;
  size: number;
  time: string;
}

export interface BackupRestoreContract {
  name: string;
  /** Why the last start could not put it back. */
  error: string | null;
}

export interface BackupsContract {
  backups: BackupContract[];
  folder: string;
  /** How many completed backups retention keeps. */
  kept: number;
  /** Max age in days; 0 disables age-based pruning. */
  retentionDays: number;
  running: boolean;
  /** The backup the next start puts back. */
  restore: BackupRestoreContract | null;
}
