import { Eye, X } from "lucide-react";
import type { ViewAsTarget } from "./viewAs";

/**
 * Header banner shown while an administrator is previewing FileDeck as another account (D5 / I15).
 * Visibility-only mode: file downloads, previews and write actions are disabled until the admin exits.
 */
export function ViewAsBanner({ target, adminName, onExit }: { target: ViewAsTarget; adminName: string; onExit: () => void }) {
  const kindLabel = target.kind === "virt" ? "virtual account" : "system user";
  return (
    <div className="ed-banner viewas-banner" role="status">
      <Eye aria-hidden="true" />
      <span className="viewas-text">
        <strong>Viewing as <bdi>{target.name}</bdi></strong> ({kindLabel}). Visibility only: file downloads, previews and changes are disabled.
      </span>
      <button type="button" onClick={onExit}>
        <X aria-hidden="true" /> Back to <bdi>{adminName}</bdi>
      </button>
    </div>
  );
}
