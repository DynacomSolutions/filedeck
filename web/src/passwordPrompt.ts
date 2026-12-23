/** Pure helpers for unified password prompts and view labels (free of CSS imports for Node unit tests). */
export type LockState = "none" | "required" | "incorrect" | "saved";
export type PasswordTargetKind = "archive" | "pdf" | "source";

const TARGET_NOUN: Record<PasswordTargetKind, string> = {
  archive: "archive",
  pdf: "PDF",
  source: "network source",
};

/** Pure: unified label and placeholder text naming the specific PDF, archive, or network source. */
export function passwordPromptText(state: LockState, targetKind: PasswordTargetKind = "archive", targetName?: string, explicitLabel?: string): { label: string; placeholder: string } {
  const cleanName = targetName?.trim();
  const noun = TARGET_NOUN[targetKind];
  const label = explicitLabel ?? (cleanName ? `Password for ${cleanName}` : `Password (${noun})`);
  const placeholder = state === "none"
    ? "Not password protected"
    : state === "saved"
      ? "Using the saved password"
      : state === "incorrect"
        ? "Wrong password, try again"
        : cleanName
          ? `Enter password for ${cleanName}`
          : `This ${noun} is password protected`;
  return { label, placeholder };
}

/** Label for the disk tab: "Live disks" for a single node, "Disk pressure" for the fleet-wide view. */
export function diskTabLabel(node: string | null | undefined): string {
  return node ? "Live disks" : "Disk pressure";
}
