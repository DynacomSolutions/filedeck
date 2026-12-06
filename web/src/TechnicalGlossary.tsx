import { BookOpen } from "lucide-react";
import { useId, useRef } from "react";
import type { ReactNode } from "react";

const ABBREVIATIONS = {
  GiB: "gibibyte",
  TiB: "tebibyte",
  SFTP: "SSH File Transfer Protocol",
  S3: "Simple Storage Service",
  SMB: "Server Message Block",
  WebDAV: "Web Distributed Authoring and Versioning",
  QR: "quick response",
  TTL: "time to live",
  "SHA-256": "Secure Hash Algorithm 256-bit",
} as const;

export function Abbreviation({ term }: { term: keyof typeof ABBREVIATIONS }) {
  return <abbr title={ABBREVIATIONS[term]}>{term}</abbr>;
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

/**
 * A native disclosure keeps the glossary out of the normal shortcut list until requested,
 * while still exposing every term to keyboard and assistive-technology users.
 */
export function TechnicalGlossary() {
  return (
    <details className="technical-glossary">
      <summary>Technical terms explained</summary>
      <GlossaryTerms />
    </details>
  );
}

function GlossaryTerms() {
  return (
    <dl>
      {TECHNICAL_TERMS.map(({ term, description }) => (
        <div key={term}>
          <dt>{term === "Hash (SHA-256)" ? <>Hash (<Abbreviation term="SHA-256" />)</> :
            Object.hasOwn(ABBREVIATIONS, term) ? <Abbreviation term={term as keyof typeof ABBREVIATIONS} /> : term}</dt>
          <dd>{description}</dd>
        </div>
      ))}
    </dl>
  );
}

export function GlossaryButton() {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button type="button" className="glossary-trigger" aria-haspopup="dialog" aria-controls={id} onClick={(event) => {
        event.currentTarget.focus();
        dialog.current?.showModal();
      }}><BookOpen aria-hidden="true" size={16} />Glossary</button>
      <dialog ref={dialog} id={id} className="glossary-dialog" aria-labelledby={`${id}-heading`}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}>
        <header>
          <h2 id={`${id}-heading`}>Glossary</h2>
          <button type="button" onClick={() => dialog.current?.close()}>Close</button>
        </header>
        <GlossaryTerms />
      </dialog>
    </>
  );
}

export function ViewLede({ children }: { children: ReactNode }) {
  return <div className="view-lede">{children} <GlossaryButton /></div>;
}
