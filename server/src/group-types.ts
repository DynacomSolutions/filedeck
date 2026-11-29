export interface Statistics {
  min: number;
  max: number;
  mean: number;
  resting: number;
}

export interface IOPressure {
  read: Statistics | null;
  write: Statistics | null;
  utilisation: Statistics | null;
}

export interface StorageGroup {
  name: string;
  bytes: number;
  scannedAt: number | null;
  stale: boolean;
  notStored: boolean;
  errors: number;
  hardLinks: "heavy" | "normal" | "unknown";
  unattributed?: true;
  /** the rest of a drive that the account may not open (`restrictGroups`): no name of a group, no path */
  restricted?: true;
  /** the folders of the group on its node (its rule paths), only for a group the account may open */
  paths?: string[];
  io?: IOPressure;
}

export interface StorageDrive {
  id: string;
  /** the part of a node that an account may not open (`restrictGroups`): a size only, with no device, mount or capacity */
  restricted?: true;
  devices: { name: string; model: string | null }[];
  mounts: string[];
  usedBytes: number | null;
  capacityBytes: number | null;
  overageBytes: number;
  groups: StorageGroup[];
  io?: IOPressure;
}

export interface StorageNode {
  node: string;
  drives: StorageDrive[];
}

export interface GroupsResult {
  nodes: StorageNode[];
  unavailable: string[];
  io: { status: "disabled" | "available" | "unavailable"; sampledAt?: number; stale?: boolean };
}
