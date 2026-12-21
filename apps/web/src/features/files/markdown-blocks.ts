import { marked } from 'marked'
// Importing the DOM-free renderer applies the shared marked config (gfm/breaks +
// diff-aware code renderer) in both the file preview and transcript Worker.
import '@/lib/markdown-renderer'
// The file preview additionally shares the path linkifier and new-tab rewriter
// with the chat render path.
import {
  addCodeCopyButtons,
  externalizeLinks,
  linkifyCodePaths,
  sanitizeMarkdownHtml,
} from '@/lib/markdown'

export interface RenderBlocksOptions {
  /** Map a relative image src to a servable URL; return null to leave it as-is. */
  resolveAsset?: (src: string) => string | null
}

function countNewlines(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i += 1) if (s.charCodeAt(i) === 10) n += 1
  return n
}

// Rewrite relative <img src>. Absolute (http/https/data/blob), protocol-relative,
// and root-absolute srcs are left untouched. marked always emits double-quoted
// attributes, so matching `src="…"` is sufficient (single-quoted src is not produced).
function rewriteImageSrc(html: string, resolveAsset?: (src: string) => string | null): string {
  if (!resolveAsset) return html
  return html.replace(
    /(<img\b[^>]*?\bsrc=")([^"]*)(")/g,
    (full, pre: string, src: string, post: string) => {
      if (/^(https?:|data:|blob:|\/\/|\/)/i.test(src)) return full
      const url = resolveAsset(src)
      return url ? `${pre}${url}${post}` : full
    },
  )
}

/**
 * @internal — UNSANITIZED. Returns raw HTML; NEVER render its output into the DOM.
 * Use {@link renderMarkdownBlocks} for anything that reaches a browser. Exported only
 * so the source-line map can be unit-tested deterministically (without DOMPurify, whose
 * behavior differs under happy-dom).
 *
 * Assembles markdown into HTML where each top-level block is wrapped in
 * `<div class="md-block" data-source-line="N" data-source-end="M">` (1-based first and
 * last source line). Pure and
 * deterministic — this is the unit that carries the source-line map.
 */
export function assembleMarkdownBlocksUnsafe(text: string, opts: RenderBlocksOptions = {}): string {
  const tokens = marked.lexer(text)
  let offset = 0
  let out = ''
  for (const token of tokens) {
    const line = countNewlines(text.slice(0, offset)) + 1
    const single = [token] as typeof tokens
    // Carry reference-link definitions collected during lexing so reflinks resolve.
    ;(single as unknown as { links?: unknown }).links = (
      tokens as unknown as { links?: unknown }
    ).links
    const inner = marked.parser(single)
    offset += token.raw.length
    if (!inner.trim()) continue // skip whitespace-only 'space' tokens
    // The block's last non-blank line, so a quote from the preview can name the
    // range it came from (POD-2057), not just where it starts.
    const end = line + countNewlines(token.raw.trimEnd())
    out += `<div class="md-block" data-source-line="${line}" data-source-end="${end}">${inner}</div>`
  }
  return rewriteImageSrc(linkifyCodePaths(out), opts.resolveAsset)
}

/**
 * Markdown → sanitized HTML for rendering in the browser. `opts` (e.g. `resolveAsset`)
 * are applied during assembly, before sanitization. Uses the shared Markdown
 * sanitizer, which blocks forms and styles and keeps validated `podium:` anchor
 * hrefs, <div>, class, and data-source-line anchors. Code blocks get their copy
 * button after sanitizing.
 */
export function renderMarkdownBlocks(text: string, opts: RenderBlocksOptions = {}): string {
  return externalizeLinks(
    addCodeCopyButtons(sanitizeMarkdownHtml(assembleMarkdownBlocksUnsafe(text, opts))),
  )
}
