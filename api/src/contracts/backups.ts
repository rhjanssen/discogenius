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
  /** How many the weekly backup keeps. */
  kept: number;
  running: boolean;
  /** The backup the next start puts back. */
  restore: BackupRestoreContract | null;
}
