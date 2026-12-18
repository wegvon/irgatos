import { Fragment, memo, type ReactNode } from "react";

/**
 * A small Markdown reader for replies: paragraphs, headings, lists, bold,
 * italic, inline and fenced code, and links. It builds React elements from
 * text only, so HTML in a reply is shown as text and can never run.
 */

const INLINE =
  /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*|_[^_\n]+_)|(\[[^\]\n]+\]\([^)\s]+\))|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

/** Only web and mail links; `javascript:` and friends become plain text. */
export function safeHref(url: string): string | null {
  try {
    const parsed = new URL(url, "https://invalid.local");
    if (parsed.origin === "https://invalid.local") return null;
    return ["http:", "https:", "mailto:"].includes(parsed.protocol)
      ? parsed.href
      : null;
  } catch {
    return null;
  }
}

function link(href: string, label: ReactNode, key: number, raw: string) {
  const safe = safeHref(href);
  if (!safe) return <Fragment key={key}>{raw}</Fragment>;
  return (
    <a key={key} href={safe} target="_blank" rel="noopener noreferrer">
      {label}
    </a>
  );
}

export function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(INLINE)) {
    const [raw, code, bold, italic, md, bare] = match;
    const at = match.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    last = at + raw.length;
    if (code) out.push(<code key={key++}>{code.slice(1, -1)}</code>);
    else if (bold) out.push(<strong key={key++}>{inline(bold.slice(2, -2))}</strong>);
    else if (italic) out.push(<em key={key++}>{inline(italic.slice(1, -1))}</em>);
    else if (md) {
      const split = md.indexOf("](");
      out.push(link(md.slice(split + 2, -1), inline(md.slice(1, split)), key++, raw));
    } else if (bare) out.push(link(bare, bare, key++, raw));
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function lines(text: string, key: number) {
  const parts = text.split("\n");
  return parts.map((line, i) => (
    <Fragment key={`${key}-${i}`}>
      {inline(line)}
      {i < parts.length - 1 && <br />}
    </Fragment>
  ));
}

const BULLET = /^\s*[-*+]\s+/;
const NUMBER = /^\s*\d+[.)]\s+/;
const HEADING = /^(#{1,6})\s+(.*)$/;

export function blocks(text: string): ReactNode[] {
  const src = text.replace(/\r\n?/g, "\n").split("\n");
  const out: ReactNode[] = [];
  let i = 0;
  let key = 0;
  while (i < src.length) {
    const line = src[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = line.match(/^\s*(```+|~~~+)\s*([\w+-]*)/);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < src.length && !src[i].trim().startsWith(fence[1])) body.push(src[i++]);
      i++;
      out.push(
        <pre key={key++} data-lang={fence[2] || undefined}>
          <code>{body.join("\n")}</code>
        </pre>,
      );
      continue;
    }
    const heading = line.match(HEADING);
    if (heading) {
      out.push(
        <p key={key++} className="tp-md-heading">
          {inline(heading[2])}
        </p>,
      );
      i++;
      continue;
    }
    const marker = BULLET.test(line) ? BULLET : NUMBER.test(line) ? NUMBER : null;
    if (marker) {
      const items: string[] = [];
      while (i < src.length && marker.test(src[i])) {
        let item = src[i++].replace(marker, "");
        // Indented lines continue the item above.
        while (i < src.length && /^\s{2,}\S/.test(src[i]) && !marker.test(src[i])) {
          item += `\n${src[i++].trim()}`;
        }
        items.push(item);
      }
      const children = items.map((item, n) => <li key={n}>{lines(item, n)}</li>);
      out.push(
        marker === BULLET ? <ul key={key++}>{children}</ul> : <ol key={key++}>{children}</ol>,
      );
      continue;
    }
    const para: string[] = [];
    while (
      i < src.length &&
      src[i].trim() &&
      !BULLET.test(src[i]) &&
      !NUMBER.test(src[i]) &&
      !HEADING.test(src[i]) &&
      !/^\s*(```|~~~)/.test(src[i])
    ) {
      para.push(src[i++]);
    }
    out.push(<p key={key++}>{lines(para.join("\n"), key)}</p>);
  }
  return out;
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="tp-md" dir="auto">
      {blocks(text)}
    </div>
  );
});
