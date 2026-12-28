import { t, type MessageKey } from "./i18n/index.ts";

/** Pure helpers for unified password prompts and view labels (free of CSS imports for Node unit tests). */
export type LockState = "none" | "required" | "incorrect" | "saved";
export type PasswordTargetKind = "archive" | "pdf" | "source";

const TARGET_KEY: Record<PasswordTargetKind, MessageKey> = {
  archive: "pw.target.archive",
  pdf: "pw.target.pdf",
  source: "pw.target.source",
};

/** Pure: unified label and placeholder text naming the specific PDF, archive, or network source. */
export function passwordPromptText(state: LockState, targetKind: PasswordTargetKind = "archive", targetName?: string, explicitLabel?: string): { label: string; placeholder: string } {
  const cleanName = targetName?.trim();
  const noun = t(TARGET_KEY[targetKind]);
  const label = explicitLabel ?? (cleanName ? t("pw.labelNamed", { name: cleanName }) : t("pw.labelKind", { kind: noun }));
  const placeholder = state === "none"
    ? t("pw.placeholder.none")
    : state === "saved"
      ? t("pw.placeholder.saved")
      : state === "incorrect"
        ? t("pw.placeholder.incorrect")
        : cleanName
          ? t("pw.placeholder.enterNamed", { name: cleanName })
          : t("pw.placeholder.protectedKind", { kind: noun });
  return { label, placeholder };
}

/** Label for the disk tab: "Live disks" for a single node, "Disk pressure" for the fleet-wide view. */
export function diskTabLabel(node: string | null | undefined): string {
  return node ? t("pw.diskTab.live") : t("pw.diskTab.pressure");
}
