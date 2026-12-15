import { runInNewContext } from 'node:vm'
import type { IssueViewModel } from '@podium/client-core/replica'
import { asArtifactId, asIssueId, type IssuePanelArtifact } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import {
  endAtTagBoundary,
  HTML_ZOOM_REPORTER,
  htmlDataUri,
  htmlWithBase,
  htmlWithViewport,
  issueArtifactHref,
  issueArtifactPreview,
  sandboxedArtifactHtml,
} from './issue-artifacts'

function issue(overrides: Partial<IssueViewModel> = {}): IssueViewModel {
  return {
    id: asIssueId('iss_art'),
    seq: 1,
    title: 'Task',
    repoPath: '/repo',
    worktreePath: '/repo/.worktrees/POD-1',
    ...overrides,
  } as IssueViewModel
}

const shot: IssuePanelArtifact = {
  path: '/repo/.worktrees/POD-1/shot.png',
  title: 'Shot',
  addedAt: '2026-08-13T00:00:00.000Z',
  artifactId: asArtifactId('art_1'),
}

describe('issueArtifactHref', () => {
  it('prefers the permanent store when the artifact has an id', () => {
    const href = issueArtifactHref(issue(), shot, 'https://podium.local')
    expect(href).toContain('/files/artifact/')
    expect(href).not.toContain('/workspace/')
    expect(href).toContain(encodeURIComponent('iss_art'))
    expect(href).toContain(encodeURIComponent('art_1'))
  })

  it('falls back to the live worktree route for a path-only entry', () => {
    const href = issueArtifactHref(
      issue(),
      { path: '/repo/.worktrees/POD-1/notes.md', addedAt: shot.addedAt },
      'https://podium.local',
    )
    expect(href).toContain('/files/asset?')
    expect(href).toContain('notes.md')
  })
})

describe('workspace-scoped issueArtifactHref', () => {
  it('keeps sibling assets in the selected workspace path', () => {
    const href = issueArtifactHref(
      issue(),
      { ...shot, entry: 'site/index.html' },
      'https://podium.local',
      'ws_b',
    )
    expect(href).toBe(
      'https://podium.local/files/artifact/workspace/ws_b/iss_art/art_1/site/index.html',
    )
    expect(new URL('image.png', href ?? '').pathname).toBe(
      '/files/artifact/workspace/ws_b/iss_art/art_1/site/image.png',
    )
  })
})
describe('issueArtifactPreview', () => {
  it('classifies images, html concepts, and markdown for in-app viewing', () => {
    expect(issueArtifactPreview('a.png')).toBe('image')
    expect(issueArtifactPreview('deck.html')).toBe('html')
    expect(issueArtifactPreview('notes.md')).toBe('markdown')
    expect(issueArtifactPreview('log.txt')).toBe('text')
    expect(issueArtifactPreview('spec.PDF')).toBe('pdf')
    expect(issueArtifactPreview('blob.bin')).toBe('file')
  })
})

describe('htmlWithViewport', () => {
  const meta = '<meta name="viewport" content="width=device-width, initial-scale=1">'

  it('gives a page without a viewport the phone width, zoom left on', () => {
    const out = htmlWithViewport('<!doctype html><html><head><title>d</title></head></html>')
    expect(out).toBe(`<!doctype html><html><head>${meta}<title>d</title></head></html>`)
    expect(out).not.toMatch(/maximum-scale|user-scalable/)
  })

  it('keeps the doctype first and handles a bare fragment', () => {
    expect(htmlWithViewport('<!DOCTYPE html><p>hi</p>')).toBe(`<!DOCTYPE html>${meta}<p>hi</p>`)
    expect(htmlWithViewport('<p>hi</p>')).toBe(`${meta}<p>hi</p>`)
  })

  it("leaves the author's own viewport alone, even one that turns zoom off", () => {
    const own = '<head><meta content="width=600" name=viewport></head>'
    expect(htmlWithViewport(own)).toBe(own)
    const locked =
      '<head><meta name="viewport" content="width=device-width, user-scalable=no"></head>'
    expect(htmlWithViewport(locked)).toBe(locked)
  })
})

describe('htmlWithBase', () => {
  const href = 'https://podium.local/files/artifact/iss/art/deck.html'

  it('injects <base> right after <head> so relative bundle refs resolve', () => {
    const out = htmlWithBase('<html><head><title>d</title></head><body/></html>', href)
    expect(out).toContain(`<head><base href="${href}"><title>`)
  })

  it('keeps the doctype first — a tag before it would trigger quirks mode', () => {
    const out = htmlWithBase('<!DOCTYPE html><p>hi</p>', href)
    expect(out.startsWith('<!DOCTYPE html><base href=')).toBe(true)
  })

  it('prepends when the document is a bare fragment', () => {
    expect(htmlWithBase('<p>hi</p>', href)).toBe(`<base href="${href}"><p>hi</p>`)
  })

  it('respects a base the document already declares', () => {
    const doc = '<head><base href="https://elsewhere/"></head>'
    expect(htmlWithBase(doc, href)).toBe(doc)
  })

  it('escapes quotes so a hostile URL cannot break out of the attribute', () => {
    const out = htmlWithBase('<p/>', 'https://x/a"onload="alert(1)')
    expect(out).toContain('href="https://x/a&quot;onload=&quot;alert(1)"')
  })
})

describe('endAtTagBoundary', () => {
  it('drops a tag the cap cut in half', () => {
    expect(endAtTagBoundary('<p>a</p><div class="w')).toBe('<p>a</p>')
    expect(endAtTagBoundary('<p>a</p><')).toBe('<p>a</p>')
  })

  it('leaves a document that ends on a complete tag alone', () => {
    expect(endAtTagBoundary('<p>a</p>')).toBe('<p>a</p>')
    expect(endAtTagBoundary('<p>trailing text')).toBe('<p>trailing text')
    expect(endAtTagBoundary('')).toBe('')
  })

  it('is not fooled by a < inside earlier text', () => {
    expect(endAtTagBoundary('<p>a &lt; b</p><span')).toBe('<p>a &lt; b</p>')
    expect(endAtTagBoundary('<p>1 < 2</p>')).toBe('<p>1 < 2</p>')
  })
})

describe('htmlDataUri', () => {
  it('base64-encodes UTF-8 the way the platform decoders expect', () => {
    // atob sees the raw bytes; TextDecoder turns them back into the string.
    const roundtrip = (s: string) => {
      const uri = htmlDataUri(s)
      const b64 = uri.slice(uri.indexOf(',') + 1)
      return new TextDecoder().decode(Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0)))
    }
    expect(htmlDataUri('').startsWith('data:text/html;charset=utf-8;base64,')).toBe(true)
    for (const doc of ['<p>a</p>', '<p>ab</p>', '<p>abc</p>', '<h1>héllo ⣿ 日本語</h1>']) {
      expect(roundtrip(doc)).toBe(doc)
    }
  })

  it('pads to a length divisible by four', () => {
    for (const doc of ['a', 'ab', 'abc', 'abcd']) {
      const b64 = htmlDataUri(doc).split(',')[1] ?? ''
      expect(b64.length % 4).toBe(0)
    }
  })
})

describe('sandboxedArtifactHtml', () => {
  const url = 'https://podium.example/files/artifact/issue/art/site/index.html'

  it.each([
    '<!doctype html><html><head><title>Concept</title></head><body>Hi</body></html>',
    '<button onclick="this.textContent=\'clicked\'">Hi</button>',
    '<!-- <head>decoy</head> --><script>fetch("https://attacker.example")</script>',
    '</iframe><script>parent.location="https://attacker.example"</script>',
  ])('puts untrusted markup inside a single script-only sandbox: %s', (html) => {
    const doc = new DOMParser().parseFromString(sandboxedArtifactHtml(html, url), 'text/html')
    const meta = doc.head.firstElementChild
    expect(meta?.getAttribute('http-equiv')).toBe('Content-Security-Policy')
    const policy = meta?.getAttribute('content') ?? ''
    for (const directive of [
      "default-src 'none'",
      "connect-src 'none'",
      "form-action 'none'",
      "script-src 'unsafe-inline' 'unsafe-eval'",
      'frame-src about:',
      'img-src https://podium.example data: blob:',
      'base-uri https://podium.example',
    ])
      expect(policy).toContain(directive)
    expect(doc.querySelectorAll('iframe')).toHaveLength(1)
    expect(doc.querySelectorAll('script')).toHaveLength(0)
    const frame = doc.querySelector('iframe')
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts')
    expect(frame?.getAttribute('srcdoc')).toContain(html.includes('<head>') ? '<head>' : html)
  })

  it('keeps bundle paths, inline interaction, Unicode and the author viewport inside the frame', () => {
    const html = `<html><head><meta name="viewport" content="width=600"></head><body>
      <img src="hero.png"><button onclick="this.textContent='日本語 &amp; é'">Click</button>
      </body></html>`
    const doc = new DOMParser().parseFromString(sandboxedArtifactHtml(html, url), 'text/html')
    const child = new DOMParser().parseFromString(
      doc.querySelector('iframe')?.getAttribute('srcdoc') ?? '',
      'text/html',
    )
    expect(child.head.firstElementChild?.getAttribute('http-equiv')).toBe('Content-Security-Policy')
    expect(child.querySelector('base')?.getAttribute('href')).toBe(url)
    expect(child.querySelector('meta[name=viewport]')?.getAttribute('content')).toBe('width=600')
    expect(child.querySelector('button')?.getAttribute('onclick')).toBe(
      "this.textContent='日本語 & é'",
    )
    expect(new URL(child.querySelector('img')?.getAttribute('src') ?? '', url).pathname).toBe(
      '/files/artifact/issue/art/site/hero.png',
    )
  })
})

describe('HTML zoom reporter', () => {
  it('tracks wrapper pinch zoom and relays only its own child messages on Android', () => {
    const postMessage = vi.fn()
    const child = {}
    const listeners = new Map<string, (event: { source: object; data: string }) => void>()
    let resize = () => {}
    const viewport = {
      scale: 1,
      addEventListener: (_: string, listener: () => void) => {
        resize = listener
      },
    }
    const window = {
      ReactNativeWebView: { postMessage },
      visualViewport: viewport,
      addEventListener: (
        name: string,
        listener: (event: { source: object; data: string }) => void,
      ) => listeners.set(name, listener),
    }
    const context = { window, document: { getElementById: () => ({ contentWindow: child }) } }
    runInNewContext(HTML_ZOOM_REPORTER, context)
    runInNewContext(HTML_ZOOM_REPORTER, context)
    listeners.get('message')?.({ source: {}, data: 'podium-pull-close' })
    listeners.get('message')?.({ source: child, data: 'arbitrary script' })
    expect(postMessage).not.toHaveBeenCalled()
    listeners.get('message')?.({ source: child, data: 'podium-pull-close' })
    expect(postMessage).toHaveBeenLastCalledWith('podium-pull-close')
    viewport.scale = 1.5
    resize()
    expect(postMessage).toHaveBeenLastCalledWith('podium-zoom:1')
    viewport.scale = 1
    resize()
    expect(postMessage).toHaveBeenLastCalledWith('podium-zoom:0')
    expect(postMessage).toHaveBeenCalledTimes(3)
  })
})
