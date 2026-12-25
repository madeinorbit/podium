import { Image, Linking, Platform, ScrollView, StyleSheet, Text, View } from 'react-native'
import { color, font, leading, radius, sans, space } from '../theme/theme'
import { Icon } from './Icon'
import { FileText, X } from './icons'
import { PressableScale } from './PressableScale'
import {
  type ComposerAttachment,
  type ComposerAttachmentsApi,
  UNNAMED_ATTACHMENT,
} from './useComposerAttachments'

/**
 * The chips above the composer field: what is about to ride with this prompt.
 *
 * A chip has to say three things at a glance — what it is, whether it made it,
 * and how to take it back — inside about 64pt of height, which is all a floating
 * capsule can spend before it starts eating the conversation. An image says it
 * by BEING itself; anything else says it with a glyph and a name. The upload
 * state is a dim veil rather than a spinner: a spinner on a thumbnail reads as
 * "loading the picture", which is the one thing that is not happening.
 */
export function AttachmentStrip({
  attachments,
  onRemove,
  retry,
}: {
  attachments: readonly ComposerAttachment[]
  onRemove: (id: string) => void
  /** Upload a refused file again (web). */
  retry?: ComposerAttachmentsApi['retry']
}) {
  if (attachments.length === 0) return null
  const uploading = attachments.filter((attachment) => attachment.state === 'uploading').length
  return (
    <View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.strip}
        style={styles.scroller}
      >
        {attachments.map((attachment) => {
          const failed = attachment.state === 'failed'
          return (
            <View
              key={attachment.id}
              testID="composer-attachment"
              style={[styles.chip, failed && styles.chipFailed]}
            >
              {attachment.previewUri ? (
                <Image
                  source={{ uri: attachment.previewUri }}
                  accessibilityLabel={attachment.name}
                  resizeMode="cover"
                  style={[styles.thumb, attachment.state === 'uploading' && styles.pending]}
                />
              ) : (
                <View style={[styles.doc, attachment.state === 'uploading' && styles.pending]}>
                  <Icon as={FileText} size={14} color={color.textDim} />
                  <Text style={styles.docName} numberOfLines={1}>
                    {attachment.name}
                  </Text>
                </View>
              )}
              {failed && !attachment.planLimitReached && Platform.OS !== 'web' ? (
                <Text
                  accessibilityLabel={`${attachment.name}: ${attachment.error ?? 'Upload failed.'}`}
                  style={styles.failedMark}
                  numberOfLines={2}
                >
                  {attachment.error ?? 'Upload failed.'}
                </Text>
              ) : null}
              <PressableScale
                accessibilityRole="button"
                accessibilityLabel={`Remove ${attachment.name}`}
                onPress={() => onRemove(attachment.id)}
                hitSlop={8}
                style={styles.remove}
              >
                <View pointerEvents="none" style={styles.removeBadge}>
                  <Icon as={X} size={11} color={color.bg} />
                </View>
              </PressableScale>
            </View>
          )
        })}
      </ScrollView>
      {/* On the web a reason gets a line of its own: over the thumbnail it was
          9 px type, and a refused file had no way on but Remove. */}
      {Platform.OS === 'web' ? (
        <>
          <Text accessibilityLiveRegion="polite" style={uploading ? styles.status : styles.silent}>
            {uploading ? (uploading === 1 ? 'Uploading…' : `Uploading ${uploading} files…`) : ''}
          </Text>
          {attachments
            .filter((attachment) => attachment.state === 'failed' && !attachment.planLimitReached)
            .map((attachment) => (
              <View key={attachment.id} style={styles.failure}>
                <Text accessibilityRole="alert" style={styles.failureText}>
                  {failureLine(attachment)}
                </Text>
                {retry?.has(attachment.id) ? (
                  <PressableScale
                    accessibilityRole="button"
                    accessibilityLabel={`Try ${attachment.name} again`}
                    onPress={() => retry.run(attachment.id)}
                    style={styles.retry}
                  >
                    <Text style={styles.retryText}>Try again</Text>
                  </PressableScale>
                ) : null}
              </View>
            ))}
        </>
      ) : null}
      {attachments
        .filter((attachment) => attachment.state === 'failed' && attachment.planLimitReached)
        .map((attachment) => (
          <Text
            key={attachment.id}
            accessibilityRole="alert"
            style={{ color: color.dangerText, fontSize: font.small, paddingVertical: space.sm }}
          >
            {attachment.error}
            {attachment.upgradeUrl ? (
              <Text
                accessibilityRole="link"
                onPress={() => void Linking.openURL(attachment.upgradeUrl!)}
              >
                {' '}
                Upgrade
              </Text>
            ) : null}
          </Text>
        ))}
    </View>
  )
}

/** Names the file once, whoever wrote the reason. */
function failureLine({ name, error }: ComposerAttachment): string {
  const reason = error ?? 'Not uploaded.'
  return name === UNNAMED_ATTACHMENT || reason.includes(name) ? reason : `${name}: ${reason}`
}

const CHIP = 52

const styles = StyleSheet.create({
  scroller: {
    // The strip must not grow the capsule beyond its own content: a horizontal
    // ScrollView with no bound takes every pixel the column offers.
    flexGrow: 0,
    marginBottom: space.sm,
  },
  strip: {
    flexDirection: 'row',
    gap: space.sm,
    // Match the composer's text column, 16pt inside the surface.
    paddingHorizontal: space.xs,
    paddingTop: space.xs,
  },
  chip: {
    height: CHIP,
    borderRadius: radius.md,
    overflow: 'visible',
  },
  chipFailed: {
    opacity: 0.75,
  },
  thumb: {
    width: CHIP,
    height: CHIP,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
    backgroundColor: color.elevated,
  },
  doc: {
    height: CHIP,
    maxWidth: 148,
    minWidth: 92,
    paddingHorizontal: space.sm,
    gap: 3,
    alignItems: 'flex-start',
    justifyContent: 'center',
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
    backgroundColor: color.elevated,
  },
  docName: {
    ...sans(500),
    color: color.textDim,
    fontSize: font.micro,
  },
  pending: {
    opacity: 0.5,
  },
  status: {
    ...sans(400),
    color: color.textDim,
    fontSize: font.tiny,
    lineHeight: leading(font.tiny),
    paddingHorizontal: space.xs,
    paddingBottom: space.sm,
  },
  silent: { position: 'absolute', width: 1, height: 1, overflow: 'hidden' },
  failure: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingHorizontal: space.xs,
  },
  failureText: {
    ...sans(400),
    flex: 1,
    minWidth: 0,
    color: color.dangerText,
    fontSize: font.tiny,
    lineHeight: leading(font.tiny),
  },
  retry: { minHeight: 44, justifyContent: 'center', paddingHorizontal: space.sm },
  retryText: { ...sans(600), color: color.accentTint, fontSize: font.tiny },
  failedMark: {
    ...sans(600),
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    minHeight: 22,
    paddingHorizontal: 3,
    paddingVertical: 2,
    textAlign: 'center',
    color: color.dangerText,
    backgroundColor: color.bg,
    fontSize: 9,
    lineHeight: 10,
    borderBottomLeftRadius: radius.md,
    borderBottomRightRadius: radius.md,
  },
  remove: {
    position: 'absolute',
    top: 0,
    right: 0,
    width: 44,
    height: 44,
    paddingTop: space.xs,
    paddingRight: space.xs,
    alignItems: 'flex-end',
  },
  removeBadge: {
    width: 20,
    height: 20,
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: color.text,
  },
})
