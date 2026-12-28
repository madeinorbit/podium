import { COORDINATOR_PROMPT, countWords } from '@podium/client-core/new-task'
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Image,
  Keyboard,
  type NativeSyntheticEvent,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  type TextInputKeyPressEventData,
  useWindowDimensions,
  View,
} from 'react-native'
import { color, font, leading, sans } from '../../theme/theme'
import { AgentMark } from '../AgentMark'
import { useComposerMeasure } from '../composer-measure'
import { Glass } from '../Glass'
import { Icon } from '../Icon'
import type { AppIcon } from '../icons'
import { Cloud } from '../icons'
import { PressableScale } from '../PressableScale'
import type { ComposerAttachment } from '../useComposerAttachments'
import { ComposeMenu, type ComposeMenuItem } from './ComposeMenu'
import { COMPOSE_GUTTER } from './compose-metrics'
import { Attention, Camera, Document, Files, OpensMenu, Photos, Remove } from './compose-symbols'

/** Above this text scale the field label stacks over its value (Start Agent uses the same). */
const STACKED_FIELD_SCALE = 1.35
const PROMPT_PLACEHOLDER = 'What should change, and why?'
const WEB = Platform.OS === 'web'
/** Below this the two actions need the count's room. */
const WORD_COUNT_WIDTH = 375

export function ComposeFieldRow({
  label,
  value,
  detail,
  agent,
  cloud,
  items,
  disabled,
}: {
  label: string
  value: string
  detail?: string
  agent?: string
  cloud?: boolean
  items: readonly ComposeMenuItem[]
  disabled?: boolean
}) {
  // Large text stacks the label above its value, as the Start Agent fields do;
  // side by side every value truncated to a few letters on a small phone.
  const stacked = useWindowDimensions().fontScale > STACKED_FIELD_SCALE
  const lines = stacked ? 2 : 1
  return (
    <ComposeMenu
      label={label}
      items={items}
      disabled={disabled}
      style={{ alignSelf: 'stretch', minHeight: 44 }}
    >
      {(onPress) => {
        const content = (
          <>
            <Text style={styles.fieldLabel}>{label}</Text>
            <View style={[styles.fieldValue, stacked && styles.fieldValueStacked]}>
              {cloud ? <Icon as={Cloud} size={16} color={color.text} /> : null}
              {agent ? <AgentMark kind={agent} size={16} ink={color.text} /> : null}
              <Text numberOfLines={lines} style={styles.value}>
                {value}
              </Text>
              {detail && !stacked ? (
                <Text numberOfLines={1} style={styles.detail}>
                  {detail}
                </Text>
              ) : null}
              {items.length ? (
                <Icon as={OpensMenu} size={WEB ? 16 : 10} color={color.textMicro} />
              ) : null}
            </View>
            {/* Stacked, the detail takes its own line instead of a cramped column. */}
            {detail && stacked ? (
              <Text numberOfLines={lines} style={styles.detail}>
                {detail}
              </Text>
            ) : null}
            <View pointerEvents="none" style={styles.separator} />
          </>
        )
        // SwiftUI owns the responder on iOS, as it does for NativePicker.
        return onPress ? (
          <PressableScale
            accessibilityRole="button"
            accessibilityLabel={`${label}, ${value}${detail ? `, ${detail}` : ''}`}
            onPress={onPress}
            disabled={disabled}
            style={[styles.field, stacked && styles.fieldStacked]}
          >
            {content}
          </PressableScale>
        ) : (
          <View
            accessible
            accessibilityRole="button"
            accessibilityLabel={`${label}, ${value}${detail ? `, ${detail}` : ''}`}
            style={[styles.field, stacked && styles.fieldStacked]}
          >
            {content}
          </View>
        )
      }}
    </ComposeMenu>
  )
}

export function ComposeBody({
  fields,
  prompt,
  onPrompt,
  promptRef,
  promptReady = true,
  onPromptLayout,
  onStart,
  onCancel,
  onCoordinator,
  attachments,
  onRemoveAttachment,
  filesHint,
  note,
  noteAction,
  error,
  busy,
  onAttach,
  onPhotos,
  onCamera,
  onFiles,
  bottomInset,
  topInset = 0,
  keyboardLift = 0,
  trailingAction,
}: {
  fields: ReactNode
  prompt: string
  onPrompt: (prompt: string) => void
  promptRef?: RefObject<TextInput | null>
  promptReady?: boolean
  onPromptLayout?: (input: TextInput) => void
  onStart: () => void
  onCancel: () => void
  onCoordinator: () => void
  attachments: readonly ComposerAttachment[]
  onRemoveAttachment: (id: string) => void
  /** What attached files rule out, said under them. */
  filesHint?: string
  note?: string
  /** The way out of what the note reports, when this phone has one. */
  noteAction?: { label: string; onPress: () => void }
  error?: string | null
  busy: boolean
  /** One attach control: a phone browser's file picker already offers photos,
   *  camera and files. Native passes the three sources instead. */
  onAttach?: () => void
  onPhotos?: () => void
  onCamera?: () => void
  onFiles?: () => void
  bottomInset: number
  topInset?: number
  keyboardLift?: number
  trailingAction?: ReactNode
}) {
  const words = countWords(prompt)
  const { width: windowWidth } = useWindowDimensions()
  const ownRef = useRef<TextInput>(null)
  const inputRef = promptRef ?? ownRef
  const scrollRef = useRef<ScrollView>(null)
  const keyboardVisible = keyboardLift > 0
  const wasKeyboardVisible = useRef(keyboardVisible)
  const [promptHeight, setPromptHeight] = useState<number>()
  const [placeholderHeight, setPlaceholderHeight] = useState(72)
  const [promptWidth, setPromptWidth] = useState(0)
  const [bodyHeight, setBodyHeight] = useState(0)
  const [toolbarHeight, setToolbarHeight] = useState(0)
  const [headerHeight, setHeaderHeight] = useState(0)
  const [footerHeight, setFooterHeight] = useState(0)
  const viewportHeight = Math.max(0, bodyHeight - keyboardLift - toolbarHeight)
  const minPromptHeight = prompt ? 72 : Math.max(72, placeholderHeight)
  const maxPromptHeight = viewportHeight
    ? Math.max(minPromptHeight, viewportHeight - topInset - headerHeight - footerHeight - 16)
    : undefined
  useEffect(() => {
    const dismissed = wasKeyboardVisible.current && !keyboardVisible
    wasKeyboardVisible.current = keyboardVisible
    if (!dismissed) return
    // Wait for the expanded viewport, then undo the focus scroll. The explicit
    // header inset keeps UIKit's sheet adjustment from leaving the rows at y=0.
    const frame = requestAnimationFrame(() => {
      scrollRef.current?.scrollTo({ y: -topInset, animated: false })
    })
    return () => cancelAnimationFrame(frame)
  }, [keyboardVisible, topInset])
  const measure = useCallback((height: number) => setPromptHeight(Math.max(72, height)), [])
  useComposerMeasure(inputRef, prompt, promptWidth, measure)
  const onKeyPress = (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
    const key = event.nativeEvent as TextInputKeyPressEventData & {
      metaKey?: boolean
      ctrlKey?: boolean
    }
    if (key.key === 'Escape') {
      event.preventDefault()
      onCancel()
    }
    if (key.key === 'Enter' && (key.metaKey || key.ctrlKey)) {
      event.preventDefault()
      onStart()
    }
  }
  return (
    <View
      testID="compose-body"
      style={[styles.body, { paddingBottom: keyboardLift }]}
      onLayout={(event) => setBodyHeight(event.nativeEvent.layout.height)}
    >
      <ScrollView
        ref={scrollRef}
        testID="compose-scroll"
        style={[styles.scroll, { maxHeight: bodyHeight ? viewportHeight : undefined }]}
        automaticallyAdjustContentInsets={false}
        automaticallyAdjustKeyboardInsets={false}
        contentInsetAdjustmentBehavior="never"
        contentInset={{ top: topInset, bottom: 0, left: 0, right: 0 }}
        contentOffset={{ x: 0, y: -topInset }}
        scrollIndicatorInsets={{ top: topInset }}
        // SwiftUI menus handle touches outside RN's responder system. With
        // "handled", ScrollView treats them as background taps and blurs.
        keyboardShouldPersistTaps="always"
        keyboardDismissMode="interactive"
        contentContainerStyle={styles.content}
      >
        <View
          testID="compose-fields"
          onLayout={(event) => setHeaderHeight(event.nativeEvent.layout.height)}
        >
          {fields}
          {note ? (
            <View style={styles.note}>
              <Icon as={Attention} size={16} color={color.accentTint} />
              <View style={styles.noteBody}>
                <Text selectable accessibilityLiveRegion="polite" style={styles.noteText}>
                  {note}
                </Text>
                {noteAction ? (
                  <PressableScale
                    accessibilityRole="button"
                    onPress={noteAction.onPress}
                    style={({ pressed }) => [styles.noteAction, pressed && styles.dimmed]}
                  >
                    <Text style={styles.noteActionText}>{noteAction.label}</Text>
                  </PressableScale>
                ) : null}
              </View>
            </View>
          ) : null}
        </View>
        {promptReady ? (
          <View>
            {/* UITextView measures its text, not the wrapped placeholder, and draws
              its placeholder on one line. This read-only copy, with the field's typography
              and insets, draws the placeholder (wrapping at large Dynamic Type)
              behind the transparent input and sizes the empty field. */}
            {!prompt ? (
              <TextInput
                testID="compose-placeholder-measure"
                // A read-only UITextView lays the text out exactly like the
                // input above it at every size; a Text sat 0.67pt higher.
                editable={false}
                multiline
                scrollEnabled={false}
                value={PROMPT_PLACEHOLDER}
                accessible={false}
                aria-hidden
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                style={[styles.prompt, styles.placeholderMeasure]}
                onLayout={(event) => setPlaceholderHeight(event.nativeEvent.layout.height)}
              />
            ) : null}
            <TextInput
              ref={inputRef}
              autoFocus
              multiline
              scrollEnabled={
                maxPromptHeight !== undefined && (promptHeight ?? 0) >= maxPromptHeight
              }
              editable={!busy}
              accessibilityLabel="Task prompt"
              // Kept for VoiceOver; the visible placeholder is the Text behind.
              placeholder={PROMPT_PLACEHOLDER}
              placeholderTextColor="transparent"
              value={prompt}
              onChangeText={onPrompt}
              onKeyPress={onKeyPress}
              onLayout={(event) => {
                setPromptWidth(event.nativeEvent.layout.width)
                if (inputRef.current) onPromptLayout?.(inputRef.current)
              }}
              onContentSizeChange={
                WEB ? undefined : (event) => measure(event.nativeEvent.contentSize.height)
              }
              // Native must keep its intrinsic height. Feeding its last measurement
              // back as height caps UIKit's next measurement and clips later lines.
              style={[
                styles.prompt,
                WEB && styles.promptWeb,
                { minHeight: minPromptHeight, maxHeight: maxPromptHeight },
                WEB && promptHeight !== undefined
                  ? { height: Math.min(promptHeight, maxPromptHeight ?? promptHeight) }
                  : undefined,
              ]}
              textAlignVertical="top"
              selectionColor={color.accentTint}
            />
          </View>
        ) : (
          <View testID="compose-prompt-pending" style={[styles.prompt, { height: 72 }]} />
        )}
        <View
          testID="compose-footer"
          onLayout={(event) => setFooterHeight(event.nativeEvent.layout.height)}
        >
          {attachments.length ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="always"
              contentContainerStyle={styles.attachments}
            >
              {attachments.map((file) => (
                <View
                  key={file.id}
                  style={[styles.attachment, !file.previewUri && styles.document]}
                >
                  {file.previewUri ? (
                    <Image
                      accessibilityLabel={file.name}
                      source={{ uri: file.previewUri }}
                      resizeMode="cover"
                      style={styles.preview}
                    />
                  ) : (
                    <>
                      <Icon as={Document} size={18} color={color.textDim} />
                      <Text style={styles.filename} numberOfLines={2}>
                        {file.name}
                      </Text>
                    </>
                  )}
                  {file.state === 'uploading' ? (
                    <View style={styles.uploading}>
                      <ActivityIndicator size="small" color={color.text} />
                    </View>
                  ) : null}
                  {file.error ? (
                    WEB ? (
                      <View style={styles.fileFailed}>
                        <Icon as={Attention} size={20} color={color.dangerText} />
                      </View>
                    ) : (
                      <Text accessibilityRole="alert" style={styles.fileError} numberOfLines={3}>
                        {file.error}
                      </Text>
                    )
                  ) : null}
                  <PressableScale
                    accessibilityRole="button"
                    accessibilityLabel={`Remove ${file.name}`}
                    disabled={busy}
                    onPress={() => onRemoveAttachment(file.id)}
                    hitSlop={8}
                    style={styles.remove}
                  >
                    <View pointerEvents="none" style={styles.removeBadge}>
                      <Icon as={Remove} size={20} color={color.text} />
                    </View>
                  </PressableScale>
                </View>
              ))}
            </ScrollView>
          ) : null}
          {/* 72px holds no sentence: the phone web says why under the strip. */}
          {WEB
            ? attachments
                .filter((file) => file.error)
                .map((file) => (
                  <Text key={file.id} accessibilityRole="alert" style={styles.fileReason}>
                    {file.name} was not attached. {file.error}
                  </Text>
                ))
            : null}
          {filesHint ? <Text style={[styles.fileReason, styles.fileHint]}>{filesHint}</Text> : null}
          {busy || prompt.includes(COORDINATOR_PROMPT) ? null : WEB ? (
            <PressableScale
              accessibilityRole="button"
              accessibilityLabel="Add a coordinator prompt"
              onPress={onCoordinator}
              scaleTo={1}
              style={({ pressed }) => [styles.tipRow, pressed && styles.dimmed]}
            >
              <Text style={styles.tipText}>
                Something big? <Text style={styles.tipLink}>Add a coordinator prompt</Text>
              </Text>
            </PressableScale>
          ) : (
            <Text style={styles.tip}>
              Something big?{' '}
              <Text
                accessibilityRole="button"
                accessibilityLabel="Try adding a coordinator prompt"
                onPress={onCoordinator}
                style={styles.tipLink}
              >
                Try adding a coordinator prompt
              </Text>
            </Text>
          )}
          {error ? (
            <Text selectable accessibilityRole="alert" style={styles.error}>
              {error}{' '}
              {WEB ? 'Nothing you wrote is lost.' : 'Your request and selections are still saved.'}
            </Text>
          ) : null}
        </View>
        <PressableScale
          testID="compose-dismiss-keyboard"
          accessible={false}
          {...(WEB ? { tabIndex: -1 as const, 'aria-hidden': true } : {})}
          // The empty space under a short prompt belongs to the prompt. iOS uses
          // it to put the keyboard away; a phone browser has its own Done key.
          onPress={WEB ? () => inputRef.current?.focus() : Keyboard.dismiss}
          style={styles.dismissArea}
        />
      </ScrollView>
      <View
        testID="compose-toolbar"
        onLayout={(event) => setToolbarHeight(event.nativeEvent.layout.height)}
        style={[styles.toolbar, { paddingBottom: keyboardLift > 0 ? 8 : Math.max(8, bottomInset) }]}
      >
        {WEB ? (
          <View style={styles.attach}>
            <Tool
              symbol={Files}
              label="Attach photos or files"
              onPress={onAttach}
              disabled={busy}
            />
          </View>
        ) : (
          <Glass interactive style={styles.tools}>
            <Tool symbol={Photos} label="Photo library" onPress={onPhotos} disabled={busy} />
            <Tool symbol={Camera} label="Camera" onPress={onCamera} disabled={busy} />
            <Tool symbol={Files} label="Attach file" onPress={onFiles} disabled={busy} />
          </Glass>
        )}
        {words && (!WEB || windowWidth >= WORD_COUNT_WIDTH) ? (
          <Text style={styles.wordCount} numberOfLines={1}>
            {words} {words === 1 ? 'word' : 'words'}
          </Text>
        ) : null}
        {trailingAction}
      </View>
    </View>
  )
}

function Tool({
  symbol,
  label,
  onPress,
  disabled,
}: {
  symbol: AppIcon
  label: string
  onPress?: () => void
  disabled: boolean
}) {
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled || !onPress}
      accessibilityState={{ disabled: disabled || !onPress }}
      onPress={onPress}
      style={styles.tool}
    >
      <Icon as={symbol} size={20} color={onPress && !disabled ? color.text : color.textMicro} />
    </PressableScale>
  )
}

const styles = StyleSheet.create({
  body: { flex: 1, minHeight: 0 },
  // The body owns keyboard clearance; the measured bar owns the remaining
  // bottom inset. Keep prompt sizing inside that same bounded viewport.
  scroll: { flex: 1, minHeight: 0, overflow: 'hidden' },
  content: { flexGrow: 1, paddingBottom: 16 },
  dismissArea: { flex: 1, minHeight: 0 },
  field: {
    width: '100%',
    alignSelf: 'stretch',
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: COMPOSE_GUTTER,
  },
  separator: {
    position: 'absolute',
    left: COMPOSE_GUTTER,
    right: 0,
    bottom: 0,
    height: StyleSheet.hairlineWidth,
    backgroundColor: color.border,
  },
  // A minimum, not a width: at accessibility sizes a fixed 68pt column broke
  // "Project" and "Machine" mid-word. The value side shrinks instead.
  fieldLabel: {
    ...sans(400),
    fontSize: 15,
    minWidth: 68,
    flexShrink: 0,
    color: color.textDim,
  },
  fieldValue: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 8 },
  fieldStacked: {
    flexDirection: 'column',
    alignItems: 'stretch',
    gap: 2,
    paddingVertical: 8,
  },
  fieldValueStacked: { flex: 0, alignSelf: 'stretch' },
  value: { ...sans(400), fontSize: 15, color: color.text, flexShrink: 1 },
  detail: { ...sans(400), fontSize: 15, color: color.textDim, flexShrink: 2 },
  note: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    paddingHorizontal: COMPOSE_GUTTER,
    paddingTop: 12,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
  },
  noteBody: { flex: 1, minWidth: 0 },
  noteText: { ...sans(400), fontSize: 13, lineHeight: 18, color: color.textDim },
  noteAction: {
    minHeight: 44,
    marginBottom: -12,
    justifyContent: 'center',
    alignSelf: 'flex-start',
  },
  noteActionText: { ...sans(600), fontSize: font.small, color: color.accentTint },
  dimmed: { opacity: 0.6 },
  prompt: {
    ...sans(400),
    fontSize: 17,
    lineHeight: 22,
    minHeight: 72,
    color: color.text,
    paddingHorizontal: COMPOSE_GUTTER,
    paddingTop: 12,
    paddingBottom: 0,
  },
  // The whole sheet is the prompt's field: the caret says where typing goes,
  // and the browser's own focus frame would box one part of the page.
  promptWeb: {
    ...({ resize: 'none' } as object),
  },
  placeholderMeasure: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    minHeight: 0,
    color: color.textMicro,
    pointerEvents: 'none',
  },
  attachments: { paddingHorizontal: COMPOSE_GUTTER, paddingTop: 12, gap: 8 },
  attachment: {
    width: 72,
    height: 72,
    borderRadius: 8,
    overflow: 'hidden',
    backgroundColor: color.quaternaryFill,
  },
  preview: { width: 72, height: 72 },
  document: { width: 152, padding: 12, justifyContent: 'space-between' },
  filename: { ...sans(400), fontSize: 13, lineHeight: 16, color: color.text },
  remove: {
    position: 'absolute',
    top: 0,
    right: 0,
    width: 44,
    height: 44,
    paddingTop: 4,
    paddingRight: 4,
    alignItems: 'flex-end',
  },
  removeBadge: {
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: color.groupedCard,
    alignItems: 'center',
    justifyContent: 'center',
  },
  uploading: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.3)',
  },
  fileError: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    ...sans(400),
    fontSize: 11,
    lineHeight: 14,
    padding: 4,
    paddingTop: 24,
    color: color.dangerText,
    backgroundColor: color.surface,
  },
  fileFailed: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: color.surface,
  },
  fileReason: {
    ...sans(400),
    paddingHorizontal: COMPOSE_GUTTER,
    paddingTop: 8,
    color: color.dangerText,
    fontSize: font.tiny,
    lineHeight: leading(font.tiny),
  },
  tip: {
    ...sans(400),
    paddingHorizontal: COMPOSE_GUTTER,
    paddingTop: 16,
    color: color.textDim,
    fontSize: 13,
    lineHeight: 18,
  },
  fileHint: { color: color.textDim },
  tipRow: {
    minHeight: 44,
    marginTop: 4,
    paddingHorizontal: COMPOSE_GUTTER,
    justifyContent: 'center',
    alignSelf: 'flex-start',
  },
  tipText: { ...sans(400), color: color.textDim, fontSize: 13, lineHeight: 18 },
  tipLink: { color: color.workingText },
  error: {
    ...sans(400),
    paddingHorizontal: COMPOSE_GUTTER,
    paddingVertical: 16,
    color: color.dangerText,
    fontSize: 13,
    lineHeight: 20,
  },
  toolbar: {
    flexShrink: 0,
    paddingTop: 8,
    paddingHorizontal: COMPOSE_GUTTER,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  // The glyph sits on the text column; its 44px target reaches past it.
  attach: { marginLeft: -12 },
  tools: { flexDirection: 'row', borderRadius: 6 },
  tool: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  wordCount: {
    ...sans(400),
    color: color.textMicro,
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
})
