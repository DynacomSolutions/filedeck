import { Eye, X } from "lucide-react";
import { useT } from "./i18n";
import type { ViewAsTarget } from "./viewAs";

/**
 * Header banner shown while an administrator is previewing FileDeck as another account (D5 / I15).
 * Visibility-only mode: file downloads, previews and write actions are disabled until the admin exits.
 */
export function ViewAsBanner({ target, adminName, onExit }: { target: ViewAsTarget; adminName: string; onExit: () => void }) {
  const t = useT();
  const kindLabel = target.kind === "virt" ? t("viewAs.virtualAccount") : t("viewAs.systemUser");
  return (
    <div className="ed-banner viewas-banner" role="status">
      <Eye aria-hidden="true" />
      <span className="viewas-text">
        <strong>{t("viewAs.bannerPrefix")} <bdi>{target.name}</bdi></strong> {t("viewAs.bannerSuffix", { kind: kindLabel })}
      </span>
      <button type="button" onClick={onExit}>
        <X aria-hidden="true" /> {t("viewAs.backTo")} <bdi>{adminName}</bdi>
      </button>
    </div>
  );
}
