import { Message } from "./Message";
import { SkeletonLines } from "./Skeleton";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { PlainOrCode } from "./PlainOrCode";

const MAX_HIGHLIGHT = 256 * 1024;
import DOMPurify from "dompurify";
import { Marked } from "marked";
import { fileUrl } from "./api";
import { t as translate, useI18n } from "./i18n";
import * as Ic from "lucide-react";

const MAX = 1024 * 1024;
const md = new Marked({ gfm: true, breaks: false });

/** Folder of a virtual path and a relative reference resolved against it, never above "/". */
export function resolveRef(dir: string, ref: string): string {
  const out: string[] = ref.startsWith("/") ? [] : dir.split("/").filter(Boolean);
  for (const seg of ref.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return "/" + out.join("/");
}

let ctx: { node: string; dir: string } = { node: "", dir: "/" };
let hooked = false;
function hook() {
  if (hooked) return;
  hooked = true;
  DOMPurify.addHook("afterSanitizeAttributes", (el) => {
    // Prevent untrusted Markdown from using FileDeck's own CSS classes (e.g. modal-back, modal) or dialog roles to imitate UI chrome.
    el.removeAttribute("id");
    el.removeAttribute("role");
    if (el.tagName === "CODE") {
      const langs = (el.getAttribute("class") ?? "").split(/\s+/).filter((c) => /^language-[a-z0-9_+-]+$/i.test(c));
      if (langs.length) el.setAttribute("class", langs.join(" "));
      else el.removeAttribute("class");
    } else {
      el.removeAttribute("class");
    }
    // GFM task lists render disabled checkboxes; any other input (an image button) can load an address
    if (el.tagName === "INPUT" && (el.getAttribute("type") ?? "").toLowerCase() !== "checkbox") return el.remove();
    // a task-list checkbox has no label of its own: name it by its item's text
    if (el.tagName === "INPUT") el.setAttribute("aria-label", (el.parentElement?.textContent ?? "").trim().slice(0, 120) || "Task");
    if (el.tagName !== "A" && el.tagName !== "IMG") {
      // nothing but links (clicked) and images (rewritten) may carry an address; anything else would load it on render
      for (const a of Array.from(el.attributes)) if (isRemoteRef(a.value)) el.removeAttribute(a.name);
    }
    if (el.tagName === "A") {
      const href = el.getAttribute("href") ?? "";
      if (/^https?:\/\//i.test(href)) {
        el.setAttribute("target", "_blank");
        el.setAttribute("rel", "noopener noreferrer nofollow");
      } else {
        // relative links and anchors would navigate the app itself: keep the text, drop the target
        el.removeAttribute("href");
        el.removeAttribute("target");
      }
    }
    if (el.tagName === "IMG") {
      const src = el.getAttribute("src") ?? "";
      if (/^(https?:)?\/\//i.test(src) || /^data:/i.test(src) || src === "") {
        // remote images would leak the reader's address to a third party
        const alt = el.getAttribute("alt") ?? "";
        el.replaceWith(document.createTextNode(alt ? `[image: ${alt}]` : "[image blocked]"));
      } else {
        let rel = src;
        try {
          rel = decodeURI(src);
        } catch {
          /* keep as is */
        }
        const target = resolveRef(ctx.dir, rel.split(/[?#]/)[0] ?? "");
        el.setAttribute("src", fileUrl(ctx.node, target));
        // an image written without an alt attribute still needs a name: the file's own
        if (!el.hasAttribute("alt")) el.setAttribute("alt", target.slice(target.lastIndexOf("/") + 1));
        el.setAttribute("loading", "lazy");
      }
    }
  });
}

/** Markup that can make the browser fetch something by itself, other than the images the hook below rewrites. */
export const MD_FORBID_TAGS = ["style", "form", "iframe", "object", "embed", "button", "textarea", "select", "video", "audio", "source", "track", "picture", "link", "meta", "base", "svg", "math"];
export const MD_FORBID_ATTR = ["style", "id", "role", "srcset", "background", "poster", "ping", "formaction", "xlink:href"];

/** Whether an attribute value points off the page (or inlines data): such an attribute is dropped from everything except links and images. */
export const isRemoteRef = (v: string) => /^\s*((https?:)?\/\/|data:|javascript:)/i.test(v);

export function renderMarkdown(src: string, node: string, dir: string): string {
  hook();
  ctx = { node, dir };
  const html = md.parse(src, { async: false }) as string;
  return DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS: MD_FORBID_TAGS, FORBID_ATTR: MD_FORBID_ATTR });
}

/** Markdown rendered with GFM tables, task lists and code blocks; "Source" shows the raw text. */
export function MarkdownView({ node, path }: { node: string; path: string }) {
  const { t } = useI18n();
  const [text, setText] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [trunc, setTrunc] = useState(false);
  const [raw, setRaw] = useState(false);
  useEffect(() => {
    const ctl = new AbortController();
    setText(null);
    setErr(null);
    fetch(fileUrl(node, path), { headers: { range: `bytes=0-${MAX - 1}` }, signal: ctl.signal })
      .then(async (r) => {
        if (!r.ok) {
          const b = (await r.json().catch(() => null)) as { error?: string } | null;
          throw new Error(b?.error || `HTTP ${r.status}`);
        }
        const b = await r.arrayBuffer();
        setTrunc(b.byteLength >= MAX);
        setText(new TextDecoder().decode(b));
      })
      .catch((e: Error) => {
        if (e.name !== "AbortError") setErr(e.message || translate("pv.loadFailed"));
      });
    return () => ctl.abort();
  }, [node, path]);
  const html = useMemo(() => (text === null ? "" : renderMarkdown(text, node, path.slice(0, path.lastIndexOf("/")) || "/")), [text, node, path]);
  const article = useRef<HTMLElement>(null);
  const tabs = useId();
  useEffect(() => {
    const el = article.current;
    if (raw || !el) return;
    const blocks = [...el.querySelectorAll<HTMLElement>("pre > code[class*='language-']")].slice(0, 100);
    if (blocks.length === 0) return;
    let live = true;
    void (async () => {
      const m = await import("./monacoSetup");
      for (const code of blocks) {
        const info = [...code.classList].find((c) => c.startsWith("language-"))?.slice(9) ?? "";
        const lang = m.languageForFence(info);
        const src = (code.textContent ?? "").replace(/\n$/, "");
        if (!lang || lang === "plaintext" || !src || src.length > MAX_HIGHLIGHT / 4) continue;
        const out = await m.colorizeSafe(src, lang);
        if (live && code.isConnected) code.innerHTML = out;
      }
    })().catch((e) => console.warn("md-highlight", e));
    return () => {
      live = false;
    };
  }, [html, raw]);
  if (err) return <div className="pad"><Message kind="error">{err}</Message></div>;
  if (text === null) return <SkeletonLines lines={10} />;
  return (
    <div className="pv-mdwrap">
      <div className="pv-tabs" role="tablist" aria-label={t("md.viewAria")}>
        <button role="tab" id={`${tabs}-rendered`} aria-controls={`${tabs}-panel`} aria-selected={!raw} className={!raw ? "on" : ""} onClick={() => setRaw(false)}><Ic.Eye /> {t("md.rendered")}</button>
        <button role="tab" id={`${tabs}-source`} aria-controls={`${tabs}-panel`} aria-selected={raw} className={raw ? "on" : ""} onClick={() => setRaw(true)}><Ic.FileCode /> {t("md.source")}</button>
        {trunc && <span className="muted">{t("md.firstMib")}</span>}
      </div>
      <div id={`${tabs}-panel`} role="tabpanel" aria-labelledby={`${tabs}-${raw ? "source" : "rendered"}`} className="pv-mdpanel">
        {raw ? (
          <PlainOrCode id={fileUrl(node, path)} name="source.md" text={text} />
        ) : (
          <article
            ref={article}
            className="pv-md"
            onClick={(e) => {
              const a = (e.target as HTMLElement).closest("a");
              if (a && !a.getAttribute("href")) e.preventDefault();
            }}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        )}
      </div>
    </div>
  );
}
