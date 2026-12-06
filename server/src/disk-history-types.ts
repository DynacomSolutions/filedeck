export const DISK_HISTORY_PATH = "/api/v1/disk-history";
export const DISKS_PATH = "/api/disks";
export const DISK_ACCESS_HEADER = "x-filedeck-disk-access";
export const MOUNT_SAMPLE_HEADER = "x-filedeck-mount-sample";
export const MAX_HISTORY_POINTS = 2000;
export const DAY = 86_400_000;

export interface DiskHistoryConfig {
  intervalMs: number;
  retentionMs: number;
  highPercent: number;
  clearPercent: number;
}
