import { useHttpOrigin } from '@podium/client-core/react'
import type { FileScope } from '@podium/client-core/values'
import { observer } from '@podium/client-graph/react'
import { ExternalLink } from 'lucide-react'
import type { JSX } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { openInSystemBrowser } from '@/lib/nativeDesktop'
import { useArtifactView } from './artifact-view'
import { isPdfPath } from './file-kind'
import { rawFileUrl } from './open-in-browser'

/**
 * Hands the open file to a real browser tab: a mockup gets the whole window, and an
 * HTML file on disk runs its scripts there, which the panel's preview leaves off.
 *
 * An artifact opens at its view address (./artifact-view), so the browser needs no
 * Podium sign-in; until that address is known the file's own one stands in.
 *
 * A plain anchor rather than a scripted `window.open`: ⌘-click, middle-click and
 * "copy link" all work, and no popup blocker gets in the way.
 *
 * In the desktop shell that anchor sometimes needs help: when the page is loaded from the
 * server itself (client/daemon mode), this URL is same-origin, and a same-origin `_blank`
 * gets answered with an in-app webview window — the one place this button must not land.
 * `openInSystemBrowser` takes those over and declines the rest.
 */
export const OpenInBrowserButton = observer(function OpenInBrowserButton({
  scope,
  path,
  dirty,
  showLabel = false,
}: {
  scope: FileScope
  path: string
  /** Warn when the tab would show the on-disk bytes, not what's in the editor. */
  dirty: boolean
  showLabel?: boolean
}): JSX.Element | null {
  const httpOrigin = useHttpOrigin()
  const origin = httpOrigin || (typeof window === 'undefined' ? '' : window.location.origin)
  const pdfOnly = isPdfPath(path)
  const view = useArtifactView(scope, path)
  const raw = rawFileUrl({ httpOrigin: origin, scope, path, pdfOnly })
  const url = (!pdfOnly && view.answer) || raw
  if (!url) return null

  return (
    <Button
      nativeButton={false}
      render={
        // biome-ignore lint/a11y/useAnchorContent: Button supplies the children and accessible name.
        <a href={url} target="_blank" rel="noopener noreferrer" />
      }
      variant={showLabel ? 'outline' : 'ghost'}
      size={showLabel ? 'sm' : 'icon-xs'}
      aria-label="Open in browser"
      title="Open in browser"
      onClick={(event) => {
        if (dirty) toast.info('Opened the version saved on disk — this tab has unsaved changes.')
        const handoff = openInSystemBrowser(url)
        if (!handoff) return
        event.preventDefault()
        handoff.catch(() => {
          // Desktop apps up to 0.4.0 lost their link to the system when hosted Podium moved to
          // app.podium.do. The address still works by hand; only a newer app opens it itself.
          toast.error('Podium could not open your browser.', {
            description: 'Copy the link and paste it there. Updating the Podium app fixes this.',
            action: {
              label: 'Copy link',
              onClick: () => {
                navigator.clipboard.writeText(url).then(
                  () => toast.success('Link copied'),
                  () => toast.error('The link could not be copied.'),
                )
              },
            },
          })
        })
      }}
    >
      <ExternalLink size={14} />
      {showLabel && 'Open in browser'}
    </Button>
  )
})
