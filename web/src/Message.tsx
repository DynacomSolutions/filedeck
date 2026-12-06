import type { ReactNode } from "react";

export type MessageKind = "status" | "error" | "warning";
export type ReportMessage = (text: string, kind?: MessageKind) => void;

type Props = {
  children: ReactNode;
  kind?: MessageKind;
  id?: string;
  className?: string;
};

export function Message({ children, kind = "status", id, className }: Props) {
  return (
    <div id={id} className={className ? `app-message ${className}` : "app-message"}
      data-kind={kind} role={kind === "status" ? "status" : "alert"}>
      {children}
    </div>
  );
}
