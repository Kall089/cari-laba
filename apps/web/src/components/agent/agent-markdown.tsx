"use client";

import { Fragment, type ReactNode } from "react";

import { cx } from "@/components/ui/primitives";

/**
 * Safe, zero-dependency React Markdown renderer (`PART E §8`).
 *
 * Security invariants:
 * - NEVER uses `dangerouslySetInnerHTML` or raw HTML injection.
 * - All raw HTML tags (`<script>`, `<img onerror=...>`) render strictly as escaped React text nodes.
 * - Links (`[label](href)`) allow ONLY `https://`, `http://`, or single-slash relative paths `/...`;
 *   `javascript:`, `data:`, `vbscript:`, and protocol-relative `//...` are downgraded to plain text.
 *
 * Supported constructs:
 * - Headings (`#`..`####`), paragraphs, line breaks, horizontal rules (`---`)
 * - Unordered lists (`- `, `* `, `• `), ordered lists (`1. `)
 * - Fenced code blocks (```) and inline code (`` `...` ``)
 * - Bold (`**...**`, `__...__`), italic (`*...*`, `_..._`), safe links (`[text](url)`)
 */

const SAFE_URL_PATTERN = /^(?:https?:\/\/[^\s<>"'\\]+|\/(?![/\\])[^\s<>"'\\]*)$/i;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const MAX_INLINE_DEPTH = 4;

export function isSafeMarkdownHref(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > 2048 || CONTROL_CHAR_PATTERN.test(trimmed)) {
    return false;
  }
  return SAFE_URL_PATTERN.test(trimmed);
}

/**
 * Parses inline Markdown into pure React nodes without double-escaping or raw HTML.
 * Token precedence: inline code -> safe links -> bold -> italic.
 * Enforces flanking non-whitespace on `*italic*` so financial formulas (`100.000 * (1 - 0,19)`)
 * are never corrupted, and caps recursion depth (`MAX_INLINE_DEPTH`) against pathological nesting.
 */
export function renderInlineMarkdown(text: string, keyPrefix = "md", depth = 0): ReactNode[] {
  if (depth >= MAX_INLINE_DEPTH) {
    return [text];
  }
  const nodes: ReactNode[] = [];
  // Combined single-pass tokenizer for inline code, links, bold, and flanking italic.
  const tokenRegex =
    /`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*([^*\n]+(?:\*(?!\*)[^*\n]*)*)\*\*|__([^_\n]+(?:_(?!_)[^_\n]*)*)__|(?<!\*)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\*)|(?<!\w)_(?!\s)([^_\n]+?)(?<!\s)_(?!\w)/g;

  let lastIndex = 0;
  let tokenIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const key = `${keyPrefix}-${tokenIdx}`;
    tokenIdx += 1;

    if (match[1] !== undefined) {
      // Inline code
      nodes.push(
        <code
          key={key}
          className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono text-[13px] text-text-primary"
        >
          {match[1]}
        </code>,
      );
    } else if (match[2] !== undefined && match[3] !== undefined) {
      // Link
      const label = match[2];
      const href = match[3];
      if (isSafeMarkdownHref(href)) {
        const isExternal = /^https?:\/\//i.test(href);
        nodes.push(
          <a
            key={key}
            href={href}
            {...(isExternal ? { target: "_blank", rel: "noopener noreferrer" } : {})}
            className="font-medium text-text-primary underline underline-offset-4 hover:text-action-bg"
          >
            {label}
          </a>,
        );
      } else {
        nodes.push(<Fragment key={key}>{label}</Fragment>);
      }
    } else if (match[4] !== undefined || match[5] !== undefined) {
      // Bold (recursively allow inline code/links inside bold)
      const inner = match[4] ?? match[5] ?? "";
      nodes.push(
        <strong key={key} className="font-semibold text-text-primary">
          {renderInlineMarkdown(inner, `${key}-b`, depth + 1)}
        </strong>,
      );
    } else if (match[6] !== undefined || match[7] !== undefined) {
      // Italic
      const inner = match[6] ?? match[7] ?? "";
      nodes.push(
        <em key={key} className="italic">
          {renderInlineMarkdown(inner, `${key}-i`, depth + 1)}
        </em>,
      );
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

export function AgentInlineMarkdown({
  content,
  className,
}: {
  readonly content: string;
  readonly className?: string;
}) {
  return <span className={className}>{renderInlineMarkdown(content, "inl")}</span>;
}

type MarkdownBlock =
  | { readonly kind: "heading"; readonly level: 1 | 2 | 3 | 4; readonly text: string }
  | { readonly kind: "code"; readonly language: string; readonly code: string }
  | { readonly kind: "ul"; readonly items: readonly string[] }
  | { readonly kind: "ol"; readonly start: number; readonly items: readonly string[] }
  | { readonly kind: "hr" }
  | { readonly kind: "paragraph"; readonly lines: readonly string[] };

const HEADING_LINE_REGEX = /^(#{1,4})\s+(.+)$/;
const UL_LINE_REGEX = /^(?:[-*•])\s+(.+)$/;
const OL_LINE_REGEX = /^(\d{1,3})\.\s+(.+)$/;
const HR_LINE_REGEX = /^(?:---|___|\*\*\*)\s*$/;
const CODE_FENCE_REGEX = /^```([a-zA-Z0-9_-]*)\s*$/;

function parseMarkdownBlocks(raw: string): readonly MarkdownBlock[] {
  const normalized = raw.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const blocks: MarkdownBlock[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = trimmed.match(CODE_FENCE_REGEX);
    if (fenceMatch) {
      const language = fenceMatch[1] ?? "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i] ?? "";
        if (/^```\s*$/.test(nextLine.trim())) {
          i += 1;
          break;
        }
        codeLines.push(nextLine);
        i += 1;
      }
      blocks.push({ kind: "code", language, code: codeLines.join("\n") });
      continue;
    }

    // Horizontal rule
    if (HR_LINE_REGEX.test(trimmed)) {
      blocks.push({ kind: "hr" });
      i += 1;
      continue;
    }

    // Heading
    const headingMatch = trimmed.match(HEADING_LINE_REGEX);
    if (headingMatch && headingMatch[1] && headingMatch[2]) {
      const level = Math.min(4, Math.max(1, headingMatch[1].length)) as 1 | 2 | 3 | 4;
      blocks.push({ kind: "heading", level, text: headingMatch[2].trim() });
      i += 1;
      continue;
    }

    // Unordered list
    const ulMatch = trimmed.match(UL_LINE_REGEX);
    if (ulMatch) {
      const items: string[] = [];
      while (i < lines.length) {
        const curTrim = (lines[i] ?? "").trim();
        const itemMatch = curTrim.match(UL_LINE_REGEX);
        if (!itemMatch || !itemMatch[1]) break;
        items.push(itemMatch[1].trim());
        i += 1;
      }
      blocks.push({ kind: "ul", items });
      continue;
    }

    // Ordered list
    const olMatch = trimmed.match(OL_LINE_REGEX);
    if (olMatch && olMatch[1]) {
      const start = Number.parseInt(olMatch[1], 10) || 1;
      const items: string[] = [];
      while (i < lines.length) {
        const curTrim = (lines[i] ?? "").trim();
        const itemMatch = curTrim.match(OL_LINE_REGEX);
        if (!itemMatch || !itemMatch[2]) break;
        items.push(itemMatch[2].trim());
        i += 1;
      }
      blocks.push({ kind: "ol", start, items });
      continue;
    }

    // Paragraph (accumulate consecutive non-block lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const curLine = lines[i] ?? "";
      const curTrim = curLine.trim();
      if (
        curTrim.length === 0 ||
        CODE_FENCE_REGEX.test(curTrim) ||
        HR_LINE_REGEX.test(curTrim) ||
        HEADING_LINE_REGEX.test(curTrim) ||
        UL_LINE_REGEX.test(curTrim) ||
        OL_LINE_REGEX.test(curTrim)
      ) {
        break;
      }
      paraLines.push(curLine);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ kind: "paragraph", lines: paraLines });
    }
  }

  return blocks;
}

export function AgentMarkdown({
  content,
  className,
}: {
  readonly content: string;
  readonly className?: string;
}) {
  const blocks = parseMarkdownBlocks(content);
  if (blocks.length === 0) {
    return null;
  }

  return (
    <div
      className={cx(
        "space-y-2.5 text-[15px] leading-[22px] text-text-secondary [overflow-wrap:anywhere]",
        className,
      )}
    >
      {blocks.map((block, bIdx) => {
        const key = `blk-${bIdx}`;
        switch (block.kind) {
          case "heading": {
            const headingClass =
              block.level <= 2
                ? "pt-1 text-base leading-6 font-bold text-text-primary"
                : "pt-0.5 text-[15px] leading-5 font-bold text-text-primary";
            if (block.level === 1) {
              return (
                <h3 key={key} className={headingClass}>
                  {renderInlineMarkdown(block.text, key)}
                </h3>
              );
            }
            if (block.level === 2) {
              return (
                <h3 key={key} className={headingClass}>
                  {renderInlineMarkdown(block.text, key)}
                </h3>
              );
            }
            return (
              <h4 key={key} className={headingClass}>
                {renderInlineMarkdown(block.text, key)}
              </h4>
            );
          }

          case "code":
            return (
              <pre
                key={key}
                className="overflow-x-auto rounded-xl border border-hairline bg-surface-subtle p-3 font-mono text-xs leading-5 text-text-primary"
              >
                <code>{block.code}</code>
              </pre>
            );

          case "hr":
            return <hr key={key} className="border-hairline" />;

          case "ul":
            return (
              <ul key={key} className="list-disc space-y-1.5 pl-5">
                {block.items.map((item, idx) => (
                  <li key={`${key}-li-${idx}`}>{renderInlineMarkdown(item, `${key}-li-${idx}`)}</li>
                ))}
              </ul>
            );

          case "ol":
            return (
              <ol key={key} start={block.start} className="list-decimal space-y-1.5 pl-5">
                {block.items.map((item, idx) => (
                  <li key={`${key}-ol-${idx}`}>{renderInlineMarkdown(item, `${key}-ol-${idx}`)}</li>
                ))}
              </ol>
            );

          case "paragraph":
            return (
              <p key={key}>
                {block.lines.map((line, idx) => (
                  <Fragment key={`${key}-ln-${idx}`}>
                    {idx > 0 && <br />}
                    {renderInlineMarkdown(line, `${key}-ln-${idx}`)}
                  </Fragment>
                ))}
              </p>
            );
        }
      })}
    </div>
  );
}
