import {
  chatImageBox,
  chatImageFacts,
  chatImageUrls,
  IMAGE_NOT_AVAILABLE,
  isImagePath,
  planItemImages,
  stagedAttachmentId,
} from '@podium/client-core/values'
import { LOADING } from '@podium/client-graph/loading'
import type { TranscriptImage, TranscriptItem } from '@podium/model'
import { machinePathBasename, resolveMachinePath } from '@podium/model'
import { lazy, Suspense, useEffect, useState } from 'react'
import { Image, Platform, ScrollView, StyleSheet, Text, View } from 'react-native'
import {
  authenticatedImageSource,
  fetchAuthenticatedAsset,
  readAuthenticatedTextPreview,
} from '../client/authenticated-assets'
import { useChatItemAttachments, useChatUploadUrl } from '../client/chat-uploads'
import { useServerProfile } from '../client/ServerProfileGate'
import { sessionAssetUrl, type TranscriptAssetContext } from '../lib/transcript-assets'
import { useDismissOnRootLeave } from '../navigation/use-dismiss-on-root-leave'
import { color, font, leading, monoLabel, radius, sans, space } from '../theme/theme'
import { ActivityModal as Modal } from './ActivityModal'
import { ChatUploadPending } from './ChatUploadPending'
import { Icon } from './Icon'
import { ImageLightbox } from './ImageLightbox'
import { FileText, ImageOff, X } from './icons'
import { PressableScale } from './PressableScale'

const ArtifactViewer = lazy(async () => ({
  default: (await import('./ArtifactViewer')).ArtifactViewer,
}))

function FileChip({ label, onPress }: { label: string; onPress?: () => void }) {
  const interactive = onPress !== undefined
  return (
    <PressableScale
      accessibilityRole={interactive ? 'button' : undefined}
      accessibilityLabel={interactive ? `Open ${label}` : undefined}
      disabled={!interactive}
      onPress={onPress}
      style={({ pressed }) => [styles.chip, pressed && styles.chipPressed]}
    >
      <Icon as={FileText} size={13} color={color.textDim} />
      <Text style={styles.chipText} numberOfLines={1}>
        {label}
      </Text>
    </PressableScale>
  )
}

/** The thumbnail's largest box: a stored image's box keeps its aspect inside it. */
export const STORED_THUMB_MAX = { width: 220, height: 140 } as const

/**
 * A STORED IMAGE (POD-9064): its box is sized from the image's width and height before any byte
 * loads, so the row's height never changes. The thumbnail is the preview; the lightbox loads the
 * image itself, or the preview when only that was kept. Served by the api role: it shows with
 * the machine off.
 */
export function StoredImageThumb({
  image,
  label,
  context,
}: {
  image: TranscriptImage
  label: string
  context: TranscriptAssetContext
}) {
  const { bearer } = useServerProfile()
  const [open, setOpen] = useState(false)
  const [noPreview, setNoPreview] = useState(false)
  const urls = chatImageUrls(context.httpOrigin, context.sessionId, image)
  const box = chatImageBox(image, STORED_THUMB_MAX.width, STORED_THUMB_MAX.height)
  const facts = chatImageFacts(image)
  const full = image.kept === 'whole' ? urls.full : urls.preview
  return (
    <>
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel={`Open image ${label}`}
        accessibilityHint={facts.previewOnly}
        onPress={() => setOpen(true)}
        style={({ pressed }) => [styles.thumbButton, pressed && styles.chipPressed]}
        testID="stored-image"
      >
        <View style={[styles.storedBox, box]} testID="stored-image-box">
          {noPreview ? (
            <Icon as={ImageOff} size={20} color={color.textDim} />
          ) : (
            <Image
              source={authenticatedImageSource(urls.preview, bearer)}
              accessibilityLabel={label}
              resizeMode="contain"
              style={box}
              onError={() => setNoPreview(true)}
            />
          )}
        </View>
        {image.kept === 'preview' ? (
          <Text style={styles.storedSize} numberOfLines={1}>
            {facts.size}
          </Text>
        ) : null}
      </PressableScale>
      <ImageLightbox
        visible={open}
        source={authenticatedImageSource(full, bearer)}
        label={label}
        onClose={() => setOpen(false)}
      />
    </>
  )
}

function UnavailableImage({ label }: { label: string }) {
  return (
    <View style={styles.chip} accessibilityLabel={`${label}: ${IMAGE_NOT_AVAILABLE}`}>
      <Icon as={ImageOff} size={13} color={color.textDim} />
      <Text style={styles.chipText} numberOfLines={1}>
        {label === IMAGE_NOT_AVAILABLE ? label : `${label}: ${IMAGE_NOT_AVAILABLE}`}
      </Text>
    </View>
  )
}

function SharedPath({
  path,
  context,
  uploadId,
}: {
  path: string
  context?: TranscriptAssetContext
  /** A chat upload named by its id alone (a path-less image turn). */
  uploadId?: string
}) {
  const { bearer } = useServerProfile()
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const [preview, setPreview] = useState(false)
  const name = machinePathBasename(path, context?.cwd ?? path)
  // A chat upload shows from the issue's stored copy (POD-2148); the daemon
  // file is the fallback for messages sent before it, and is swept after 24h.
  const stored = useChatUploadUrl(
    context?.sessionId,
    uploadId ?? (context ? stagedAttachmentId(resolveMachinePath(context.cwd, path)) : undefined),
    context?.httpOrigin,
  )
  const fallback = context && uploadId === undefined ? sessionAssetUrl(context, path) : undefined
  if (stored === LOADING && !fallback)
    return (
      <View>
        <FileChip label={name} />
        <ChatUploadPending label={name} sessionId={context?.sessionId} />
      </View>
    )
  const url = (stored === LOADING ? undefined : stored) ?? fallback
  // Failure belongs to the URL that failed: the issue's copy landing after a
  // swept daemon file failed gets its own attempt.
  const failed = failedUrl !== null && failedUrl === url
  const setFailed = () => setFailedUrl(url ?? null)

  if (!url) return <FileChip label={name} />

  if (!isImagePath(path) || failed) {
    return (
      <>
        <FileChip label={name} onPress={() => setPreview(true)} />
        {/* In the page, never by opening the address: that leaves the installed
            app, and its sign-in, behind. */}
        {preview && Platform.OS === 'web' ? (
          <Suspense fallback={null}>
            <ArtifactViewer
              artifact={{ path: name, addedAt: '' }}
              url={url}
              onClose={() => setPreview(false)}
            />
          </Suspense>
        ) : preview ? (
          <SharedFileViewer
            name={name}
            url={url}
            bearer={bearer}
            onClose={() => setPreview(false)}
          />
        ) : null}
      </>
    )
  }

  return (
    <>
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel={`Open image ${name}`}
        onPress={() => setPreview(true)}
        style={({ pressed }) => [styles.thumbButton, pressed && styles.chipPressed]}
      >
        <Image
          source={authenticatedImageSource(url, bearer)}
          accessibilityLabel={name}
          resizeMode="cover"
          style={styles.thumb}
          onError={setFailed}
        />
      </PressableScale>
      <ImageLightbox
        visible={preview}
        source={authenticatedImageSource(url, bearer)}
        label={name}
        onClose={() => setPreview(false)}
        onError={() => {
          setFailed()
          setPreview(false)
        }}
      />
    </>
  )
}

export function SharedFileViewer({
  name,
  url,
  bearer,
  onClose,
}: {
  name: string
  url: string
  bearer: string | null
  onClose(): void
}) {
  const [body, setBody] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useDismissOnRootLeave(onClose)

  useEffect(() => {
    let alive = true
    void fetchAuthenticatedAsset(url, bearer)
      .then(async (response) => {
        if (!response.ok) throw new Error(`Could not load (${response.status})`)
        const text = await readAuthenticatedTextPreview(response)
        if (alive) setBody(text)
      })
      .catch((cause: unknown) => {
        if (alive) setError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => {
      alive = false
    }
  }, [bearer, url])

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.fileViewer}>
        <View style={styles.fileViewerBar}>
          <Text style={styles.fileViewerTitle} numberOfLines={1}>
            {name}
          </Text>
          <PressableScale
            accessibilityRole="button"
            accessibilityLabel="Close file"
            onPress={onClose}
            style={styles.lightboxClose}
          >
            <Icon as={X} size={22} color={color.text} />
          </PressableScale>
        </View>
        <ScrollView contentContainerStyle={styles.fileViewerBody}>
          <Text style={styles.fileViewerText} selectable>
            {error ?? body ?? 'Loading…'}
          </Text>
        </ScrollView>
      </View>
    </Modal>
  )
}

export function SharedFiles({
  item,
  context,
  showHeader = true,
}: {
  item: TranscriptItem
  context?: TranscriptAssetContext
  showHeader?: boolean
}) {
  // An entry that names no path can still be a chat upload: the message the
  // server matched to it names the files by id (POD-2148). Its images stand for
  // the entry's image tags; any other tag keeps its chip. Stored images
  // (POD-9064) come first, each once.
  const matched = useChatItemAttachments(context?.sessionId, item.id)
  const plan = planItemImages({
    tags: item.tags ?? [],
    paths: item.toolPaths ?? [],
    attachments: matched,
  })
  const paths = plan.paths
  const stored = context ? plan.stored : []
  const uploads =
    (item.toolPaths ?? []).length === 0
      ? plan.attachments.filter((a) => a.kind === 'image' && a.id)
      : []
  const imageTags = plan.tags.filter((tag) => tag.kind === 'image')
  const tags = [
    ...imageTags.slice(uploads.length),
    ...plan.tags.filter((tag) => tag.kind !== 'image'),
  ]
  if (
    paths.length === 0 &&
    uploads.length === 0 &&
    tags.length === 0 &&
    stored.length === 0 &&
    plan.unavailable.length === 0
  )
    return null

  return (
    <View style={styles.root}>
      {showHeader ? (
        <Text style={styles.label}>{paths.length === 1 ? 'Shared a file' : 'Shared files'}</Text>
      ) : null}
      {showHeader && item.toolTitle ? <Text style={styles.caption}>{item.toolTitle}</Text> : null}
      <View style={styles.files}>
        {context
          ? stored.map((entry) => (
              <StoredImageThumb
                key={entry.key}
                image={entry.image}
                label={entry.label}
                context={context}
              />
            ))
          : null}
        {plan.unavailable.map((entry) => (
          <UnavailableImage key={entry.key} label={entry.label} />
        ))}
        {paths.map((path) => (
          <SharedPath key={path} path={path} context={context} />
        ))}
        {uploads.map((upload) => (
          <SharedPath
            key={upload.id}
            path={upload.filename}
            context={context}
            uploadId={upload.id}
          />
        ))}
        {tags.map((tag, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: transcript tags have no identity and are immutable
          <FileChip key={`${tag.kind}:${tag.label}:${index}`} label={tag.label ?? tag.kind} />
        ))}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  root: { gap: space.xs + 1, marginVertical: space.xs },
  label: { ...monoLabel(font.micro), color: color.textDim },
  caption: {
    ...sans(400),
    color: color.textDim,
    fontSize: font.small,
    lineHeight: leading(font.small),
  },
  files: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm },
  chip: {
    maxWidth: 240,
    minHeight: Platform.OS === 'web' ? 44 : 30,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: color.border,
    backgroundColor: color.surface,
  },
  chipPressed: { opacity: 0.65 },
  chipText: { ...sans(500), flexShrink: 1, color: color.textDim, fontSize: font.small },
  thumbButton: {
    borderWidth: 1,
    borderColor: color.border,
    borderRadius: radius.md,
    overflow: 'hidden',
  },
  thumb: { width: 220, height: 140, backgroundColor: color.surface },
  storedBox: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: color.surface,
  },
  storedSize: {
    ...sans(500),
    paddingHorizontal: 6,
    paddingVertical: 3,
    color: color.textDim,
    fontSize: font.micro,
  },
  lightboxClose: {
    position: 'absolute',
    top: 48,
    right: space.lg,
    zIndex: 2,
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.full,
    backgroundColor: color.surfaceHigh,
  },
  fileViewer: { flex: 1, backgroundColor: color.bg },
  fileViewerBar: {
    minHeight: 96,
    paddingTop: 48,
    paddingHorizontal: space.lg,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
  },
  fileViewerTitle: { flex: 1, color: color.text, ...sans(700), fontSize: font.body },
  fileViewerBody: { padding: space.lg },
  fileViewerText: { color: color.text, fontSize: font.small, lineHeight: leading(font.small) },
})
