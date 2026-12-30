import type { EditorView } from '@codemirror/view'
import { useCommands, useDeviceState, useHttpOrigin } from '@podium/client-core/react'
import {
  HTML_MODE_MAP_KEY,
  readFilePanelMode,
  writeFilePanelMode,
} from '@podium/client-core/ui-state'
import { type FileScope, legacyWorktreeTabId, scopeKey, tabIdFor } from '@podium/client-core/values'
import { observer } from '@podium/client-graph/react'
import { machinePathDirname } from '@podium/model'
import { Columns2, Eye, Pencil, Save, X } from 'lucide-react'
import { type JSX, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { Trpc } from '@/app/trpc'
import { Button } from '@/components/ui/button'
import { scopedAssetUrl } from '@/lib/asset-url'
import { useIsMobile } from '@/lib/hooks/use-is-mobile'
import { modChord } from '@/lib/mod-chord'
import { usePersistedUiValue } from '@/lib/use-persisted-ui-state'
import { useArtifactView } from './artifact-view'
import { DownloadFileButton } from './DownloadFileButton'
import { canSave } from './editor-save'
import { FileReadError } from './FileReadError'
import {
  buildStaticHtmlPreview,
  htmlHasScripts,
  linkedScriptPaths,
  linkedStylesheetPathsForStaticHtml,
} from './html-preview-transform'
import { OpenInBrowserButton } from './OpenInBrowserButton'
import { SourceEditor } from './SourceEditor'
import { useFileDocument } from './useFileDocument'

type Mode = 'preview' | 'source' | 'split'

export const HtmlFilePanel = observer(function HtmlFilePanel({
  scope,
  path,
  onClose,
}: {
  scope: FileScope
  path: string
  onClose: () => void
}): JSX.Element {
  const httpOrigin = useHttpOrigin(),
    { read: readFileScoped } = useCommands<Trpc>().files,
    uiState = useDeviceState()
  const doc = useFileDocument(scope, path)
  const saveFeedbackId = useId()
  const mobile = useIsMobile()
  const tabId = tabIdFor(scope, path)
  const legacyTabId = legacyWorktreeTabId(scope, path)
  // The mode map is per-user REPLICATED, so it is SUBSCRIBED rather than seeded
  // (POD-540). Seeding was worse here than elsewhere: the mount effect wrote the
  // fallback straight back into the map, so a stored mode that arrived a moment
  // later lost last-writer-wins against a default this panel never chose. The
  // stored value IS the mode now, and it is written only when the user picks one.
  const mode = usePersistedUiValue(
    HTML_MODE_MAP_KEY,
    // The shared parser reads a collection; hand it the SUBSCRIBED row so the
    // map's parsing stays in client-core and this panel stays a subscriber.
    useCallback(
      (raw: string | null): Mode =>
        readFilePanelMode({ get: () => raw }, HTML_MODE_MAP_KEY, tabId, legacyTabId) ?? 'preview',
      [tabId, legacyTabId],
    ),
  )
  const setMode = useCallback(
    (next: Mode): void => writeFilePanelMode(uiState, HTML_MODE_MAP_KEY, tabId, next),
    [uiState, tabId],
  )
  // Files on disk stay static until the reader asks for this one; a new file starts static again.
  const [scriptsRunFor, setScriptsRunFor] = useState<string | null>(null)
  const [textByPath, setTextByPath] = useState<Record<string, string>>({})
  const viewRef = useRef<EditorView | null>(null)
  const fileDir = machinePathDirname(path)

  useEffect(() => {
    if (mobile && mode === 'split') setMode('source')
  }, [mobile, mode, setMode])

  // An artifact is a page an agent built for the user to use: the server serves it ready to
  // run, with its bundle around it. Any other .html is just a file on disk.
  const isArtifact = scope.kind === 'artifact'
  const view = useArtifactView(scope, path)
  const allowScripts = !isArtifact && scriptsRunFor === tabId

  const linkedPaths = useMemo(
    () =>
      doc.status === 'ready' && !isArtifact
        ? [
            ...linkedStylesheetPathsForStaticHtml(doc.content, fileDir),
            ...(allowScripts ? linkedScriptPaths(doc.content, fileDir) : []),
          ]
        : [],
    [doc.status, doc.content, fileDir, isArtifact, allowScripts],
  )
  const linkedPathKey = linkedPaths.join('\n')

  useEffect(() => {
    let cancelled = false
    setTextByPath({})
    if (doc.status !== 'ready' || linkedPaths.length === 0) return

    void (async () => {
      const next: Record<string, string> = {}
      await Promise.all(
        linkedPaths.map(async (linkedPath) => {
          const result = await readFileScoped(scope, linkedPath)
          if (!cancelled && result.ok && result.content !== undefined)
            next[linkedPath] = result.content
        }),
      )
      if (!cancelled) setTextByPath(next)
    })()

    return () => {
      cancelled = true
    }
  }, [doc.status, linkedPathKey, readFileScoped, scope])

  const assetOrigin = httpOrigin || (typeof window === 'undefined' ? '' : window.location.origin)

  const srcDoc = useMemo(
    () =>
      isArtifact
        ? ''
        : buildStaticHtmlPreview({
            html: doc.content,
            fileDir,
            resolveAsset: (baseDir, src) =>
              scopedAssetUrl({ httpOrigin, scope, fileDir: baseDir, src }),
            readTextAsset: (absPath) => textByPath[absPath],
            allowScripts,
            assetOrigin,
          }),
    [isArtifact, doc.content, fileDir, httpOrigin, scope, textByPath, allowScripts, assetOrigin],
  )

  const handleClose = (): void => {
    if (doc.dirty && !window.confirm('You have unsaved changes. Close anyway?')) return
    onClose()
  }

  const showSource = mode === 'source' || mode === 'split'
  const showPreview = mode === 'preview' || mode === 'split'
  const fileKey = `${scopeKey(scope)}:${path}:${doc.reloadNonce}`

  return (
    <div className="flex h-full w-full min-w-0 flex-col bg-background">
      <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
          {path}
          {doc.dirty && (
            <span className="ml-1 text-amber-500" aria-label="unsaved changes">
              ●
            </span>
          )}
        </span>
        <div className="flex items-center gap-0.5 rounded-md border border-border p-0.5">
          <ModeButton
            active={mode === 'preview'}
            onClick={() => setMode('preview')}
            title="Preview"
          >
            <Eye size={13} />
          </ModeButton>
          <ModeButton active={mode === 'source'} onClick={() => setMode('source')} title="Source">
            <Pencil size={13} />
          </ModeButton>
          {!mobile && (
            <ModeButton active={mode === 'split'} onClick={() => setMode('split')} title="Split">
              <Columns2 size={13} />
            </ModeButton>
          )}
        </div>
        <span
          id={saveFeedbackId}
          role={doc.saveFeedback?.kind === 'error' ? 'alert' : 'status'}
          className={`w-20 truncate text-right text-[10px] ${
            doc.saveFeedback?.kind === 'error' ? 'text-destructive' : 'text-success'
          }`}
          title={doc.saveFeedback?.message}
        >
          {doc.saveFeedback?.message ?? ''}
        </span>
        <OpenInBrowserButton scope={scope} path={path} dirty={doc.dirty} />
        <DownloadFileButton scope={scope} path={path} dirty={doc.dirty} />
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={() => void doc.save()}
          disabled={!canSave({ editable: doc.editable, dirty: doc.dirty, saving: doc.saving })}
          pending={doc.saving}
          pendingLabel={<span className="sr-only">Saving file…</span>}
          aria-label={doc.saving ? 'Saving file…' : 'Save'}
          aria-describedby={saveFeedbackId}
          title={`Save (${modChord('S')})`}
        >
          <Save size={14} />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={handleClose}
          aria-label="Close"
          title="Close"
        >
          <X size={16} />
        </Button>
      </div>

      {isArtifact && mode === 'preview' ? (
        // The page does not wait for its source, nor for a source too large to read as text.
        <div className="flex min-h-0 flex-1">
          <ArtifactFrame view={view} nonce={doc.reloadNonce} />
        </div>
      ) : doc.status === 'error' ? (
        <FileReadError doc={doc} />
      ) : doc.status === 'loading' ? (
        <div className="p-4 text-sm text-muted-foreground/60">Loading...</div>
      ) : (
        <div className="flex min-h-0 flex-1">
          {showSource && (
            <div className={`flex min-w-0 flex-1 ${showPreview ? 'border-r border-border' : ''}`}>
              <SourceEditor
                key={fileKey}
                path={path}
                initialContent={doc.content}
                editable={doc.editable}
                onChange={doc.setContent}
                onSave={() => void doc.save()}
                viewRef={viewRef}
              />
            </div>
          )}
          {showPreview && isArtifact && <ArtifactFrame view={view} nonce={doc.reloadNonce} />}
          {showPreview && !isArtifact && (
            <div className="flex min-w-0 flex-1 flex-col">
              {!allowScripts && htmlHasScripts(doc.content) && (
                <div className="flex items-center gap-3 border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
                  <span className="min-w-0 flex-1">
                    This page has scripts. They are off for files on disk.
                  </span>
                  <Button variant="outline" size="xs" onClick={() => setScriptsRunFor(tabId)}>
                    Run scripts
                  </Button>
                </div>
              )}
              <iframe
                key={allowScripts ? 'running' : 'static'}
                title="Rendered HTML preview"
                // allow-scripts WITHOUT allow-same-origin ⇒ opaque origin: no app DOM, no
                // session cookie, no storage. The injected CSP blocks network egress.
                sandbox={allowScripts ? 'allow-scripts allow-forms allow-modals' : ''}
                srcDoc={srcDoc}
                className="h-full min-h-0 w-full flex-1 border-0 bg-white"
              />
            </div>
          )}
        </div>
      )}
    </div>
  )
})

/** What the page of an artifact may do. No allow-same-origin: the opaque origin is what keeps
 *  Podium, its cookie and its storage out of reach. The server's own header says the same for a
 *  page opened outside this frame (artifact-view-page.ts). */
const ARTIFACT_SANDBOX =
  'allow-scripts allow-forms allow-modals allow-downloads allow-pointer-lock allow-popups allow-popups-to-escape-sandbox'

const ArtifactFrame = observer(function ArtifactFrame({
  view,
  nonce,
}: {
  view: ReturnType<typeof useArtifactView>
  nonce: number
}): JSX.Element {
  if (view.error)
    return (
      <div role="alert" className="space-y-3 p-4 text-sm text-muted-foreground">
        <p>{view.error}</p>
        <Button variant="outline" size="sm" onClick={view.retry}>
          Try again
        </Button>
      </div>
    )
  if (!view.answer) return <div className="p-4 text-sm text-muted-foreground/60">Loading...</div>
  return (
    <iframe
      key={nonce}
      title="Rendered HTML preview"
      sandbox={ARTIFACT_SANDBOX}
      allow="fullscreen *; clipboard-write *"
      src={view.answer}
      className="h-full min-h-0 w-full flex-1 border-0 bg-white"
    />
  )
})

function ModeButton({
  active,
  onClick,
  title,
  children,
}: {
  active: boolean
  onClick: () => void
  title: string
  children: JSX.Element
}): JSX.Element {
  return (
    <button
      data-pressable
      type="button"
      onClick={onClick}
      title={title}
      aria-label={title}
      aria-pressed={active}
      className={`flex h-6 w-6 items-center justify-center rounded ${
        active ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground'
      }`}
    >
      {children}
    </button>
  )
}
