// @vitest-environment happy-dom
import { asArtifactId, asIssueId, asSessionId } from '@podium/model'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { AssetFilePanel } from './AssetFilePanel'

vi.mock('@podium/client-core/react', () => ({ useHttpOrigin: () => 'https://podium.test' }))
afterEach(() => {
  vi.unstubAllGlobals()
})

it.each([
  { kind: 'session' as const, sessionId: asSessionId('s1') },
  { kind: 'artifact' as const, issueId: asIssueId('iss_1'), artifactId: asArtifactId('art_1') },
])('sandboxes the $kind PDF frame and requests only PDF bytes', (scope) => {
  vi.stubGlobal('navigator', { pdfViewerEnabled: true, userAgent: 'NativeViewer' })
  const panel = document.createElement('template')
  panel.innerHTML = renderToStaticMarkup(
    <AssetFilePanel scope={scope} path="/repo/report.pdf" kind="pdf" onClose={() => {}} />,
  )
  const frame = panel.content.querySelector('iframe')
  expect(frame?.getAttribute('sandbox')).toBe('')
  const url = new URL(frame?.getAttribute('src') ?? '')
  expect(url.searchParams.get('preview')).toBe('pdf')
  expect(panel.content.querySelector('a[target="_blank"]')?.getAttribute('href')).toBe(url.href)
  if (scope.kind === 'session') expect(url.searchParams.get('path')).toBe('/repo/report.pdf')
  else expect(url.pathname).toContain('/files/artifact/iss_1/art_1/repo/report.pdf')
})

it.each([
  ['Chrome/130', true],
  ['Firefox/131', true],
  ['AppleWebKit/605.1.15 Version/26.4 Safari/605.1.15', true],
  ['WebView', false],
])('offers direct actions without a blocked PDF frame in %s', (userAgent, pdfViewerEnabled) => {
  vi.stubGlobal('navigator', { userAgent, pdfViewerEnabled })
  const panel = document.createElement('template')
  panel.innerHTML = renderToStaticMarkup(
    <AssetFilePanel
      scope={{ kind: 'session', sessionId: asSessionId('s1') }}
      path="/repo/report.pdf"
      kind="pdf"
      onClose={() => {}}
    />,
  )
  expect(panel.content.querySelector('iframe')).toBeNull()
  const open = panel.content.querySelector('a[target="_blank"]')
  const download = panel.content.querySelector('a[download]')
  expect(open?.textContent).toContain('Open in browser')
  expect(download?.textContent).toContain('Download')
  const raw = 'https://podium.test/files/asset?sessionId=s1&path=%2Frepo%2Freport.pdf'
  expect(open?.getAttribute('href')).toBe(`${raw}&preview=pdf`)
  expect(download?.getAttribute('href')).toBe(`${raw}&download=1`)
})
