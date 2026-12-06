import { X } from "lucide-react";
import { Tip } from "./Tooltip";

export function PanelCloseButton({ label, shortcut, onClose }: { label: string; shortcut?: string; onClose: () => void }) {
  return (
    <Tip label={label} shortcut={shortcut}>
      <button type="button" className="panel-close-btn" aria-label={label} onClick={onClose}><X aria-hidden="true" /></button>
    </Tip>
  );
}
