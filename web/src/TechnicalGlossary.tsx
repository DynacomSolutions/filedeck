import { BookOpen } from "lucide-react";
import { useId, useRef } from "react";
import type { ReactNode } from "react";
import { useI18n, type MessageKey } from "./i18n";

const ABBREVIATIONS: Record<string, MessageKey> = {
  GiB: "gloss.abbr.GiB",
  TiB: "gloss.abbr.TiB",
  SFTP: "gloss.abbr.SFTP",
  S3: "gloss.abbr.S3",
  SMB: "gloss.abbr.SMB",
  WebDAV: "gloss.abbr.WebDAV",
  QR: "gloss.abbr.QR",
  TTL: "gloss.abbr.TTL",
  "SHA-256": "gloss.abbr.SHA-256",
};

type AbbrKey = "GiB" | "TiB" | "SFTP" | "S3" | "SMB" | "WebDAV" | "QR" | "TTL" | "SHA-256";

export function Abbreviation({ term }: { term: AbbrKey }) {
  const { t } = useI18n();
  return <abbr title={t(ABBREVIATIONS[term]!)}>{term}</abbr>;
}

export function SourceType({ type }: { type?: string }) {
  switch (type?.toLowerCase()) {
    case "s3": return <Abbreviation term="S3" />;
    case "sftp": return <Abbreviation term="SFTP" />;
    case "smb": return <Abbreviation term="SMB" />;
    case "webdav": return <Abbreviation term="WebDAV" />;
    default: return (type ?? "net").toUpperCase();
  }
}

export const TECHNICAL_TERMS = [
  {
    term: "Node",
    description: "A connected file server. A panel shows folders and files from one node at a time.",
  },
  {
    term: "Panel",
    description: "One file-list area. Two panels make it easier to compare or copy between locations.",
  },
  {
    term: "Compare",
    description: "Checks two folders and shows which items are only on one side, changed, or the same.",
  },
  {
    term: "Quick compare",
    description: "A comparison that checks size and modified time first, then uses a file hash when needed.",
  },
  {
    term: "Hash (SHA-256)",
    description: "A fingerprint calculated from file contents. Matching fingerprints provide strong evidence that two files are identical.",
  },
  {
    term: "Job",
    description: "Background work such as copying, moving, deleting, uploading, or comparing files. It can continue while you use the app.",
  },
  {
    term: "Vault",
    description: "The hub's protected store for saved passwords used to open password-protected files. Entries can expire automatically.",
  },
  {
    term: "TTL",
    description: "Time to live: how long a saved password remains available before it expires.",
  },
  {
    term: "GiB",
    description: "A gibibyte is 1,024 mebibytes, or 1,073,741,824 bytes.",
  },
  {
    term: "TiB",
    description: "A tebibyte is 1,024 gibibytes.",
  },
  {
    term: "Inode",
    description: "A record for a file or folder on a filesystem. If there are no free inodes, you cannot create files, even when space remains.",
  },
  {
    term: "SFTP",
    description: "SSH File Transfer Protocol. It transfers files over an encrypted SSH connection.",
  },
  {
    term: "S3",
    description: "Simple Storage Service. It stores objects in buckets. The object names can form folder-like paths.",
  },
  {
    term: "SMB",
    description: "Server Message Block. It lets devices share files and folders over a network.",
  },
  {
    term: "WebDAV",
    description: "Web Distributed Authoring and Versioning. It lets you work with files on a web server.",
  },
  {
    term: "QR",
    description: "Quick response. A QR code is a square barcode you can scan to add a connection.",
  },
  {
    term: "Unattributed",
    description: "Allocated space that the storage scan did not assign to a folder group.",
  },
  {
    term: "Pressure",
    description: "How heavily work uses storage. Disk pressure can show how busy a disk is and how long work waits for reads or writes.",
  },
  {
    term: "Watcher",
    description: "The service on a node that detects changes to files and folders.",
  },
  {
    term: "Event journal",
    description: "A record of recent file and folder changes. The Live events view reads from it.",
  },
  {
    term: "Glob",
    description: "A simple filename pattern. For example, *.pdf matches filenames ending in .pdf.",
  },
  {
    term: "Regular expression",
    description: "A pattern language for more precise text searches. It is often shortened to regex.",
  },
] as const;

const GLOSSARY_ENTRIES: { id: string; abbr?: AbbrKey; termKey?: MessageKey; isHash?: boolean; descKey: MessageKey }[] = [
  { id: "Node", termKey: "gloss.term.node", descKey: "gloss.desc.node" },
  { id: "Panel", termKey: "gloss.term.panel", descKey: "gloss.desc.panel" },
  { id: "Compare", termKey: "gloss.term.compare", descKey: "gloss.desc.compare" },
  { id: "Quick compare", termKey: "gloss.term.quickCompare", descKey: "gloss.desc.quickCompare" },
  { id: "Hash (SHA-256)", isHash: true, termKey: "gloss.term.hash", descKey: "gloss.desc.hash" },
  { id: "Job", termKey: "gloss.term.job", descKey: "gloss.desc.job" },
  { id: "Vault", termKey: "gloss.term.vault", descKey: "gloss.desc.vault" },
  { id: "TTL", abbr: "TTL", descKey: "gloss.desc.ttl" },
  { id: "GiB", abbr: "GiB", descKey: "gloss.desc.gib" },
  { id: "TiB", abbr: "TiB", descKey: "gloss.desc.tib" },
  { id: "Inode", termKey: "gloss.term.inode", descKey: "gloss.desc.inode" },
  { id: "SFTP", abbr: "SFTP", descKey: "gloss.desc.sftp" },
  { id: "S3", abbr: "S3", descKey: "gloss.desc.s3" },
  { id: "SMB", abbr: "SMB", descKey: "gloss.desc.smb" },
  { id: "WebDAV", abbr: "WebDAV", descKey: "gloss.desc.webdav" },
  { id: "QR", abbr: "QR", descKey: "gloss.desc.qr" },
  { id: "Unattributed", termKey: "gloss.term.unattributed", descKey: "gloss.desc.unattributed" },
  { id: "Pressure", termKey: "gloss.term.pressure", descKey: "gloss.desc.pressure" },
  { id: "Watcher", termKey: "gloss.term.watcher", descKey: "gloss.desc.watcher" },
  { id: "Event journal", termKey: "gloss.term.eventJournal", descKey: "gloss.desc.eventJournal" },
  { id: "Glob", termKey: "gloss.term.glob", descKey: "gloss.desc.glob" },
  { id: "Regular expression", termKey: "gloss.term.regex", descKey: "gloss.desc.regex" },
];

/**
 * A native disclosure keeps the glossary out of the normal shortcut list until requested,
 * while still exposing every term to keyboard and assistive-technology users.
 */
export function TechnicalGlossary() {
  const { t } = useI18n();
  return (
    <details className="technical-glossary">
      <summary>{t("gloss.summary")}</summary>
      <GlossaryTerms />
    </details>
  );
}

function GlossaryTerms() {
  const { t } = useI18n();
  return (
    <dl>
      {GLOSSARY_ENTRIES.map((e) => (
        <div key={e.id}>
          <dt>{e.isHash ? <>{t(e.termKey!)} (<Abbreviation term="SHA-256" />)</> :
            e.abbr ? <Abbreviation term={e.abbr} /> : t(e.termKey!)}</dt>
          <dd>{t(e.descKey)}</dd>
        </div>
      ))}
    </dl>
  );
}

export function GlossaryButton() {
  const { t } = useI18n();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button type="button" className="glossary-trigger" aria-haspopup="dialog" aria-controls={id} onClick={(event) => {
        event.currentTarget.focus();
        dialog.current?.showModal();
      }}><BookOpen aria-hidden="true" size={16} />{t("gloss.button")}</button>
      <dialog ref={dialog} id={id} className="glossary-dialog" aria-labelledby={`${id}-heading`}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}>
        <header>
          <h2 id={`${id}-heading`}>{t("gloss.button")}</h2>
          <button type="button" onClick={() => dialog.current?.close()}>{t("common.close")}</button>
        </header>
        <GlossaryTerms />
      </dialog>
    </>
  );
}

export function ViewLede({ children }: { children: ReactNode }) {
  return <div className="view-lede">{children} <GlossaryButton /></div>;
}
