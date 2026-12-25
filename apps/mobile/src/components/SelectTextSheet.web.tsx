import { markdownPlainText } from '@podium/client-core/markdown-plain-text'
import { type ComponentProps, useEffect, useMemo, useRef, useState } from 'react'
import { ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { selectableProps } from '../lib/selectable'
import { useDismissOnRootLeave } from '../navigation/use-dismiss-on-root-leave'
import { color, font, leading, radius, sans, space } from '../theme/theme'
import { ActivityModal as Modal } from './ActivityModal'
import { PressableScale } from './PressableScale'

/** Safari drops the selection as the finger lands on a button, before the press. */
const SELECTION_HOLD_MS = 700

/** The words selected inside `body`, or '' when the selection is elsewhere. */
function selectedIn(body: HTMLElement | null): string {
  const selection = document.getSelection()
  if (!body || !selection || selection.isCollapsed || !selection.anchorNode) return ''
  return body.contains(selection.anchorNode) ? selection.toString() : ''
}

/**
 * SELECT TEXT on the web: the message as plain page text, so the browser's own
 * handles select any range. The iOS app uses a read-only text view; a web text
 * field would raise the keyboard over the words.
 */
export function SelectTextSheet({
  text,
  ...actions
}: Omit<ComponentProps<typeof SelectTextPage>, 'text'> & {
  /** The message's raw text; `null` hides the sheet. */
  text: string | null
}) {
  useDismissOnRootLeave(actions.onClose, text !== null)
  // The page keeps its words while it slides away.
  const [shown, setShown] = useState(text)
  if (text !== null && text !== shown) setShown(text)
  return (
    <Modal visible={text !== null} animationType="slide" onRequestClose={actions.onClose}>
      <SelectTextPage text={text ?? shown ?? ''} {...actions} />
    </Modal>
  )
}

/** Mounted only while the sheet is up. */
function SelectTextPage({
  text,
  onClose,
  onCopy,
  onQuote,
}: {
  text: string
  onClose: () => void
  onCopy: (text: string) => void
  /** Absent where the host has no composer to quote into. */
  onQuote?: ((text: string) => void) | undefined
}) {
  const insets = useSafeAreaInsets()
  const words = useRef<View>(null)
  const [selected, setSelected] = useState('')
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new message starts with nothing selected
  useEffect(() => {
    setSelected('')
    let drop: ReturnType<typeof setTimeout> | undefined
    const read = () => {
      clearTimeout(drop)
      const now = selectedIn(words.current as unknown as HTMLElement | null)
      if (now.trim()) setSelected(now)
      else drop = setTimeout(() => setSelected(''), SELECTION_HOLD_MS)
    }
    document.addEventListener('selectionchange', read)
    return () => {
      clearTimeout(drop)
      document.removeEventListener('selectionchange', read)
    }
  }, [text])
  const body = useMemo(() => markdownPlainText(text), [text])
  const part = selected.trim().length > 0
  const finish = (act: (value: string) => void) => {
    act(part ? selected : body)
    onClose()
  }
  return (
    <View style={styles.root}>
      <View style={[styles.bar, { paddingTop: insets.top }]}>
        <View style={styles.barSide} />
        <Text style={styles.title} accessibilityRole="header">
          Select text
        </Text>
        <View style={[styles.barSide, styles.barTrailing]}>
          <PressableScale
            accessibilityRole="button"
            accessibilityLabel="Done"
            onPress={onClose}
            style={styles.barButton}
          >
            <Text style={styles.done}>Done</Text>
          </PressableScale>
        </View>
      </View>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.words}>
        <View ref={words} {...selectableProps}>
          <Text selectable style={styles.text}>
            {body}
          </Text>
        </View>
      </ScrollView>
      <View style={[styles.toolbar, { paddingBottom: insets.bottom + space.md }]}>
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel={part ? 'Copy selection' : 'Copy message'}
          onPress={() => finish(onCopy)}
          style={({ pressed }) => [styles.action, pressed && styles.actionPressed]}
        >
          <Text style={styles.actionLabel}>{part ? 'Copy selection' : 'Copy all'}</Text>
        </PressableScale>
        {onQuote ? (
          <PressableScale
            accessibilityRole="button"
            accessibilityLabel={part ? 'Quote selection' : 'Quote message'}
            onPress={() => finish(onQuote)}
            style={({ pressed }) => [styles.action, pressed && styles.actionPressed]}
          >
            <Text style={styles.actionLabel}>{part ? 'Quote selection' : 'Quote all'}</Text>
          </PressableScale>
        ) : null}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: color.bg },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 56,
    paddingHorizontal: space.lg,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
  },
  barSide: { flex: 1 },
  barTrailing: { alignItems: 'flex-end' },
  barButton: { minWidth: 44, minHeight: 44, justifyContent: 'center', alignItems: 'flex-end' },
  title: { ...sans(600), color: color.text, fontSize: font.body },
  done: { ...sans(600), color: color.accentTint, fontSize: font.body },
  scroll: { flex: 1 },
  words: { padding: space.lg },
  text: {
    ...sans(400),
    color: color.text,
    fontSize: font.body,
    lineHeight: leading(font.body, 'prose'),
  },
  toolbar: {
    flexDirection: 'row',
    gap: space.sm,
    paddingHorizontal: space.lg,
    paddingTop: space.md,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.border,
  },
  action: {
    flex: 1,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.control,
    backgroundColor: color.tertiaryFill,
  },
  actionPressed: { backgroundColor: color.surfacePressed },
  actionLabel: { ...sans(600), color: color.accentTint, fontSize: font.small },
})
