import type { CodeToken } from '@podium/client-core/code-highlight'
import { Marked, marked as sharedMarked, type Tokens } from 'marked'

// This module is deliberately DOM-free. It is imported by the browser main
// thread and by the transcript Worker; sanitation, link activation, and DOM
// policy stay in markdown.ts on the browser thread.
type Highlighter = (text: string, lang?: string) => readonly CodeToken[]

export function createMarkdownRenderer(highlight?: Highlighter): (text: string) => string {
  const marked = highlight ? new Marked() : sharedMarked
  marked.setOptions({ gfm: true, breaks: true })

  function escapeHtml(s: string): string {
    return s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  }

  // Colourize unified-diff code blocks (```diff / ```patch, or an unlabelled
  // block that clearly is one). The copy button is NOT added here: the
  // sanitizer forbids <button>, so markdown.ts adds it after sanitizing.

  function renderDiff(text: string): string {
    const body = text
      .split('\n')
      .map((line) => {
        const cls =
          line.startsWith('+') && !line.startsWith('+++')
            ? 'diff-add'
            : line.startsWith('-') && !line.startsWith('---')
              ? 'diff-del'
              : line.startsWith('@@')
                ? 'diff-hunk'
                : ''
        const html = escapeHtml(line)
        return cls ? `<span class="${cls}">${html}</span>` : html
      })
      .join('\n')
    return `<pre class="chat-diff"><code>${body}</code></pre>`
  }

  marked.use({
    renderer: {
      code({ text, lang }: Tokens.Code): string {
        const language = (lang ?? '').trim().toLowerCase()
        const looksLikeDiff = language === '' && /^@@ /m.test(text) && /^[+-]/m.test(text)
        if (language === 'diff' || language === 'patch' || looksLikeDiff) return renderDiff(text)
        const cls = language ? ` class="language-${escapeHtml(language)}"` : ''
        const body = highlight
          ? highlight(text, lang)
              .map((token) => {
                const value = escapeHtml(token.text)
                const scope = token.scope?.replace(/[^a-zA-Z0-9_-]/g, '-')
                return scope ? `<span class="hljs-${scope}">${value}</span>` : value
              })
              .join('')
          : escapeHtml(text)
        return `<pre><code${cls}>${body}</code></pre>`
      },
    },
  })

  /** Markdown → unsafe HTML. Never put this string directly into the DOM. */
  return (text: string) => marked.parse(text, { async: false })
}

export const renderMarkdownUnsafe = createMarkdownRenderer()
