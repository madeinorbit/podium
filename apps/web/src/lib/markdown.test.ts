// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  linkifyCodePaths,
  linkifyRefs,
  renderMarkdown,
  renderReadoutMarkdown,
  sanitizeRenderedMarkdown,
} from './markdown'
import { setKnownRefPrefixes } from './markdown-references'
import { renderMarkdownUnsafe } from './markdown-renderer'

const stylesPath = ['src/styles.css', 'apps/web/src/styles.css']
  .map((path) => resolve(process.cwd(), path))
  .find(existsSync)
const styles = readFileSync(stylesPath ?? 'src/styles.css', 'utf8')

describe('renderMarkdown', () => {
  it('colourizes add/del/hunk lines in a diff code block', () => {
    const html = renderMarkdown('```diff\n@@ -1 +1 @@\n+added line\n-removed line\n unchanged\n```')
    // The browser keeps both the wrapper and line-level token classes.
    expect(html).toContain('<pre class="chat-diff">')
    expect(html).toContain('class="diff-add"')
    expect(html).toContain('class="diff-del"')
    expect(html).toContain('class="diff-hunk"')
  })

  it('detects an unlabelled block that is clearly a unified diff', () => {
    const html = renderMarkdown('```\n@@ -1 +1 @@\n+x\n-y\n```')
    expect(html).toContain('class="diff-add"')
  })

  it('does not flag +++/--- file headers as add/del content', () => {
    const html = renderMarkdown('```diff\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n+y\n```')
    // The header lines are escaped text, not coloured content spans.
    expect(html).not.toContain('class="diff-add">+++')
    expect(html).not.toContain('class="diff-del">---')
  })

  it('escapes HTML inside a plain code block', () => {
    const html = renderMarkdown('```\n<script>alert(1)</script>\n```')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
  })

  it('still renders ordinary markdown (bold, links)', () => {
    const html = renderMarkdown('**hi** [x](https://e.com)')
    expect(html).toContain('<strong>hi</strong>')
    expect(html).toContain('href="https://e.com"')
  })

  it('opens external links in a new tab with a safe rel', () => {
    const html = renderMarkdown('[x](https://e.com)')
    expect(html).toContain('target="_blank"')
    expect(html).toMatch(/rel="[^"]*noopener[^"]*"/)
    expect(html).toMatch(/rel="[^"]*noreferrer[^"]*"/)
  })

  it('does not add a new-tab target to in-app file-link anchors', () => {
    // file-link anchors carry data-path and no href — they open the file in the
    // deck via a click handler, so they must stay in the same window.
    const html = renderMarkdown('see `apps/web/src/derive.ts` now')
    expect(html).toContain('class="file-link"')
    const fileAnchor = html.slice(html.indexOf('<a class="file-link'))
    expect(fileAnchor.slice(0, fileAnchor.indexOf('>'))).not.toContain('target=')
  })

  it('keeps ref-link fallback anchors in the current window', () => {
    setKnownRefPrefixes(['POD'])
    const html = renderMarkdown('see POD-13')
    const refAnchor = html.slice(html.indexOf('<a class="ref-link'))
    expect(refAnchor.slice(0, refAnchor.indexOf('>'))).not.toContain('target=')
  })

  it('sanitizes unsafe worker HTML before it reaches the DOM', () => {
    const html = sanitizeRenderedMarkdown('<img src="x" onerror="alert(1)"><p>safe</p>')
    // Attribute removal alone passed under happy-dom because it lost the whole image.
    expect(html).toContain('<img src="x">')
    expect(html).not.toContain('onerror')
    expect(html).toContain('safe')
  })

  it('sanitizes later siblings without losing the first wrapper', () => {
    const html = sanitizeRenderedMarkdown(
      '<p>safe</p><img src="x" onerror="alert(1)"><script>alert(1)</script>',
    )
    expect(html).toBe('<p>safe</p><img src="x">')
  })

  it('strips readout links, images and scripts while keeping text and structure', () => {
    const html = renderReadoutMarkdown(
      '[link](https://example.com) <img src="x" onerror="alert(1)"><script>alert(1)</script>',
    )
    expect(html).toBe('<p>link </p>\n')
  })
})

describe('code block copy button', () => {
  const copyButtons = (html: string) => {
    const template = document.createElement('template')
    template.innerHTML = html
    return [...template.content.querySelectorAll('pre > .code-copy')]
  }

  it.each([
    ['chat', renderMarkdown],
    ['worker result', (text: string) => sanitizeRenderedMarkdown(renderMarkdownUnsafe(text))],
  ])('survives the %s sanitizer on fenced, plain and diff blocks', (_name, render) => {
    const html = render('```sh\necho hi\n```\n\n```\nplain\n```\n\n```diff\n@@ -1 +1 @@\n+x\n```')
    const buttons = copyButtons(html)
    expect(buttons).toHaveLength(3)
    for (const button of buttons) {
      expect(button.getAttribute('type')).toBe('button')
      expect(button.getAttribute('aria-label')).toBe('Copy code')
      expect(button.previousElementSibling?.localName).toBe('code')
    }
  })

  it('leaves authored buttons stripped and adds none to inline code', () => {
    const html = renderMarkdown('<p><button>Sign in</button></p>\n\nrun `npm test`')
    const template = document.createElement('template')
    template.innerHTML = html
    expect(template.content.querySelector('button')).toBeNull()
  })

  it('is absent from readouts, which carry nothing to click', () => {
    expect(copyButtons(renderReadoutMarkdown('```\nx\n```'))).toHaveLength(0)
  })
})

describe.each([
  ['chat', renderMarkdown],
  ['worker result', sanitizeRenderedMarkdown],
  ['readout', renderReadoutMarkdown],
])('%s Markdown safety', (_name, render) => {
  it.each([
    ['form', '<form action="https://attacker.example/c" method="post"><p>Sign in</p></form>'],
    ['input', '<p>Password: <input name="p" type="password"></p>'],
    ['button', '<p><button>Sign in</button></p>'],
    ['select', '<p><select><option>Choose</option></select></p>'],
    ['textarea', '<p><textarea>Password</textarea></p>'],
    ['option', '<p><option>Choose</option></p>'],
    ['style', '<p>Message</p><style>body { visibility: hidden }</style>'],
    ['dialog', '<dialog open>Session expired</dialog>'],
  ])('strips the %s element', (tag, markup) => {
    const template = document.createElement('template')
    template.innerHTML = render(markup)
    expect(template.content.querySelector(tag)).toBeNull()
  })

  it.each([
    ['style', 'position:fixed;inset:0'],
    ['action', 'https://attacker.example/c'],
    ['formaction', 'https://attacker.example/c'],
    ['method', 'post'],
  ])('strips the %s attribute from retained content', (attribute, value) => {
    const template = document.createElement('template')
    template.innerHTML = render(`<p ${attribute}="${value}"><strong>Message</strong></p>`)
    expect(template.content.querySelector(`[${attribute}]`)).toBeNull()
    expect(template.content.querySelector('p strong')?.textContent).toBe('Message')
  })
})

describe('linkifyCodePaths', () => {
  it('links a path-like token inside a code span', () => {
    const out = linkifyCodePaths('see <code>apps/web/src/derive.ts</code> now')
    expect(out).toContain('class="file-link"')
    expect(out).toContain('data-path="apps/web/src/derive.ts"')
  })

  it('leaves non-path code spans alone', () => {
    const out = linkifyCodePaths('<code>bun test</code>')
    expect(out).not.toContain('file-link')
  })

  it('does not touch text outside code spans', () => {
    const out = linkifyCodePaths('apps/web/src/derive.ts')
    expect(out).not.toContain('file-link')
  })
})

describe('linkifyRefs (#474)', () => {
  afterEach(() => setKnownRefPrefixes([]))

  it('keeps reference chrome independent of the open issue colour', () => {
    const selector = 'a.ref-link {'
    const start = styles.indexOf(selector)
    const end = styles.indexOf('\n}', start)
    const rule = styles.slice(start, end)

    expect(start, `${selector} not found in styles.css`).toBeGreaterThan(-1)
    expect(rule).toContain('--ref-accent: var(--info)')
    expect(rule).not.toContain('var(--issue')
  })

  it('is a no-op with no registered prefixes', () => {
    setKnownRefPrefixes([])
    expect(linkifyRefs('see POD-13')).toBe('see POD-13')
  })

  it('linkifies issue, session and draft refs for registered prefixes', () => {
    setKnownRefPrefixes(['POD'])
    const out = linkifyRefs('POD-13 and POD-13-A and POD-DRAFT-3')
    expect(out).toContain(
      '<a class="ref-link ref-link--issue" href="#POD-13" data-ref="POD-13">POD-13</a>',
    )
    expect(out).toContain(
      '<a class="ref-link ref-link--session" href="#POD-13-A" data-ref="POD-13-A">POD-13-A</a>',
    )
    expect(out).toContain(
      '<a class="ref-link ref-link--session" href="#POD-DRAFT-3" data-ref="POD-DRAFT-3">POD-DRAFT-3</a>',
    )
  })

  it('leaves unknown prefixes as plain text (avoids UTF-8 false positives)', () => {
    setKnownRefPrefixes(['POD'])
    expect(linkifyRefs('encoded as UTF-8 here')).toBe('encoded as UTF-8 here')
    expect(linkifyRefs('ZZZ-9 unknown')).toBe('ZZZ-9 unknown')
  })

  it('never links inside an existing anchor', () => {
    setKnownRefPrefixes(['POD'])
    expect(linkifyRefs('<a href="x">POD-13</a>')).toBe('<a href="x">POD-13</a>')
  })

  it.each([
    '<iframe src=/files/untrusted.svg></iframe>',
    '<img src=/files/untrusted.svg>',
    '<b>z</b>',
  ])('keeps reference-looking attribute markup inert: %s', (markup) => {
    setKnownRefPrefixes(['POD'])
    // Older engines serialize < and > literally inside quoted attributes.
    const title = `x>POD-1 ${markup}`
    const input = `<span title="${title}">t</span> POD-2`
    const result = document.createElement('template')
    result.innerHTML = linkifyRefs(input)

    expect(result.content.querySelectorAll('iframe, img, b')).toHaveLength(0)
    expect(result.content.querySelector('span')?.getAttribute('title')).toBe(title)
    expect(Array.from(result.content.querySelectorAll('*'), (node) => node.localName)).toEqual([
      'span',
      'a',
    ])
    expect(result.content.querySelector('a')?.outerHTML).toBe(
      '<a class="ref-link ref-link--issue" href="#POD-2" data-ref="POD-2">POD-2</a>',
    )
    expect(result.content.textContent).toBe('t POD-2')
  })

  it('keeps escaped markup as text when linking decoded references', () => {
    setKnownRefPrefixes(['POD'])
    const result = document.createElement('template')
    result.innerHTML = linkifyRefs('&lt;img src=x&gt; &amp; POD-1 &quot; &#80;OD-2')

    expect(result.content.querySelector('img')).toBeNull()
    expect(result.content.textContent).toBe('<img src=x> & POD-1 " POD-2')
    expect(Array.from(result.content.querySelectorAll('a'), (node) => node.dataset.ref)).toEqual([
      'POD-1',
      'POD-2',
    ])
  })

  it('leaves reference-looking comment content inert', () => {
    setKnownRefPrefixes(['POD'])
    const comment = '<!-- x>POD-1 <img src=x> -->'
    const result = document.createElement('template')
    result.innerHTML = linkifyRefs(`${comment} POD-2`)

    expect(result.innerHTML).toContain(comment)
    expect(result.content.querySelector('img')).toBeNull()
    expect(result.content.querySelectorAll('a')).toHaveLength(1)
    expect(result.content.querySelector('a')?.dataset.ref).toBe('POD-2')
  })

  it('keeps attribute markup inert through the full render path', () => {
    setKnownRefPrefixes(['POD'])
    const title = 'x>POD-1 <img src=/files/untrusted.svg>'
    const result = document.createElement('template')
    result.innerHTML = renderMarkdown(`<span title="${title}">POD-2</span>`)

    expect(result.content.querySelectorAll('iframe, img, b')).toHaveLength(0)
    expect(result.content.querySelector('span')?.getAttribute('title')).toBe(title)
    expect(result.content.querySelectorAll('a')).toHaveLength(1)
    expect(result.content.querySelector<HTMLAnchorElement>('span > a')?.dataset.ref).toBe('POD-2')
  })

  it('unwraps a code span that is nothing but a ref', () => {
    setKnownRefPrefixes(['POD'])
    expect(linkifyRefs('filed as <code>POD-13</code> today')).toBe(
      'filed as <a class="ref-link ref-link--issue" href="#POD-13" data-ref="POD-13">POD-13</a> today',
    )
  })

  it('leaves a ref quoted inside a longer code span literal', () => {
    setKnownRefPrefixes(['POD'])
    const cmd = '<code>podium issue close POD-13</code>'
    expect(linkifyRefs(cmd)).toBe(cmd)
  })

  it('leaves nested markup inside code spans literal', () => {
    setKnownRefPrefixes(['POD'])
    const code = '<code><em>POD-13</em></code>'
    expect(linkifyRefs(code)).toBe(code)
  })

  it('never unwraps a code span inside an existing anchor', () => {
    setKnownRefPrefixes(['POD'])
    const anchor = '<a href="/issues/POD-13"><code>POD-13</code></a>'
    expect(linkifyRefs(anchor)).toBe(anchor)
  })

  it('leaves an unregistered prefix wrapped in its code span', () => {
    setKnownRefPrefixes(['POD'])
    expect(linkifyRefs('<code>ZZZ-9</code>')).toBe('<code>ZZZ-9</code>')
  })

  it('never touches a fenced block, even one holding only a ref', () => {
    setKnownRefPrefixes(['POD'])
    const block = '<pre><code>POD-13</code></pre>'
    expect(linkifyRefs(block)).toBe(block)
    const langBlock = '<pre><code class="language-ts">POD-13 here</code></pre>'
    expect(linkifyRefs(langBlock)).toBe(langBlock)
  })

  it('keeps linkifying prose after an unwrapped code span', () => {
    setKnownRefPrefixes(['POD'])
    const out = linkifyRefs('<code>POD-13</code> blocks POD-14')
    expect(out).toContain('data-ref="POD-13"')
    expect(out).toContain('data-ref="POD-14"')
    expect(out).not.toContain('<code>')
  })

  it('emits the same chip whether or not the issue is known — no live state in the string (POD-1290 follow-up)', () => {
    // Live stage/availability/label used to be baked into the chip HTML, so
    // every issue-store delta that touched a referenced issue changed the
    // containing row's html string — React rewrote the row's innerHTML, the
    // reader's text selection died (measured on a 2-5s cadence, the fleet's
    // delta rate), and the layout shifted under the scroller. The chip string
    // is now STABLE; liveness is applied imperatively as attribute writes
    // by a transcript-external enhancement, never by rebuilding this html.
    setKnownRefPrefixes(['POD'])
    const out = linkifyRefs('<code>POD-13</code>')
    expect(out).toContain('data-ref="POD-13"')
    expect(out).not.toContain('data-issue-stage')
    expect(out).not.toContain('aria-label')
  })

  it('renderMarkdown linkifies a backticked ref', () => {
    setKnownRefPrefixes(['POD'])
    const html = renderMarkdown('filed as `POD-13` with an edge')
    expect(html).toContain('data-ref="POD-13"')
    expect(html).not.toContain('<code>')
  })

  it('renderMarkdown wires the ref pass end-to-end', () => {
    setKnownRefPrefixes(['POD'])
    const html = renderMarkdown('fixed in POD-13')
    expect(html).toContain('class="ref-link ref-link--issue"')
    expect(html).toContain('data-ref="POD-13"')
  })
})

it('makes Windows machine paths into transcript file chips', () => {
  for (const path of ['C:\\repo\\src\\x.ts', 'C:/repo/src/x.ts', '\\\\nas\\share\\x.ts'])
    expect(linkifyCodePaths(`<code>${path}</code>`)).toContain(`data-path="${path}"`)
})

it.each([
  '\\n',
  '\\t',
  '\\r\\n',
  '\\d',
  'a\\b',
  'src\\x.ts',
])('keeps unrooted backslash code %s as ordinary inline code', (token) => {
  const html = `<code>${token}</code>`
  expect(linkifyCodePaths(html)).toBe(html)
})
