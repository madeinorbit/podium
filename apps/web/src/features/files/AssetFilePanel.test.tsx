// @vitest-environment happy-dom
import { asArtifactId, asIssueId, asSessionId } from '@podium/model'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { AssetFilePanel } from './AssetFilePanel'

vi.mock('@podium/client-core/react', () => ({ useHttpOrigin: () => 'https://podium.test' }))
vi.mock('./OpenInBrowserButton', () => ({ OpenInBrowserButton: () => null }))
vi.mock('./DownloadFileButton', () => ({ DownloadFileButton: () => null }))

it.each([
  { kind: 'session' as const, sessionId: asSessionId('s1') },
  { kind: 'artifact' as const, issueId: asIssueId('iss_1'), artifactId: asArtifactId('art_1') },
])('sandboxes the $kind PDF frame and requests only PDF bytes', (scope) => {
  const panel = document.createElement('template')
  panel.innerHTML = renderToStaticMarkup(
    <AssetFilePanel scope={scope} path="/repo/report.pdf" kind="pdf" onClose={() => {}} />,
  )
  const frame = panel.content.querySelector('iframe')
  expect(frame?.getAttribute('sandbox')).toBe('')
  const url = new URL(frame?.getAttribute('src') ?? '')
  expect(url.searchParams.get('preview')).toBe('pdf')
  if (scope.kind === 'session') expect(url.searchParams.get('path')).toBe('/repo/report.pdf')
  else expect(url.pathname).toContain('/files/artifact/iss_1/art_1/repo/report.pdf')
})
