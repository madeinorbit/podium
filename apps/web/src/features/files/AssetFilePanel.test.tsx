// @vitest-environment happy-dom
import { asArtifactId, asIssueId, asSessionId } from '@podium/model'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { AssetFilePanel } from './AssetFilePanel'

vi.mock('@podium/client-core/react', () => ({ useHttpOrigin: () => 'https://podium.test' }))

it.each([
  { kind: 'session' as const, sessionId: asSessionId('s1') },
  { kind: 'worktree' as const, root: '/repo' },
  { kind: 'artifact' as const, issueId: asIssueId('iss_1'), artifactId: asArtifactId('art_1') },
])('offers a checked PDF link and a download without embedding the $kind file', (scope) => {
  const panel = document.createElement('template')
  panel.innerHTML = renderToStaticMarkup(
    <AssetFilePanel scope={scope} path="/repo/report.pdf" kind="pdf" onClose={() => {}} />,
  )
  expect(panel.content.querySelector('iframe, object, embed')).toBeNull()
  const open = panel.content.querySelector('a[target="_blank"]')
  const download = panel.content.querySelector('a[download]')
  expect(open?.textContent).toContain('Open in browser')
  expect(download?.textContent).toContain('Download')
  const url = new URL(open?.getAttribute('href') ?? '')
  expect(url.searchParams.get('preview')).toBe('pdf')
  if (scope.kind === 'artifact')
    expect(url.pathname).toBe('/files/artifact/iss_1/art_1/repo/report.pdf')
  else expect(url.searchParams.get('path')).toBe('/repo/report.pdf')
  url.searchParams.delete('preview')
  url.searchParams.set('download', '1')
  expect(download?.getAttribute('href')).toBe(url.href)
})
