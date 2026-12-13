import { useHttpOrigin } from '@podium/client-core/react'
import type { FileScope } from '@podium/client-core/values'
import { ExternalLink } from 'lucide-react'
import type { JSX } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { openInSystemBrowser } from '@/lib/nativeDesktop'
import { isPdfPath } from './file-kind'
import { rawFileUrl } from './open-in-browser'

/**
 * Hands the open file to a real browser tab. The panel's HTML preview runs in an
 * opaque-origin iframe with scripts off outside artifact scope, so a mockup only
 * shows its true self in a browser — this is that escape hatch.
 *
 * A plain anchor rather than a scripted `window.open`: ⌘-click, middle-click and
 * "copy link" all work, and no popup blocker gets in the way.
 *
 * In the desktop shell that anchor sometimes needs help: when the page is loaded from the
 * server itself (client/daemon mode), this URL is same-origin, and a same-origin `_blank`
 * gets answered with an in-app webview window — the one place this button must not land.
 * `openInSystemBrowser` takes those over and declines the rest.
 */
export function OpenInBrowserButton({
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
  const url = rawFileUrl({ httpOrigin: origin, scope, path, pdfOnly: isPdfPath(path) })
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
          toast.error('Could not hand the file to your browser.')
        })
      }}
    >
      <ExternalLink size={14} />
      {showLabel && 'Open in browser'}
    </Button>
  )
}
