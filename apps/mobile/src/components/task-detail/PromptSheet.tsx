import { useState } from 'react'
import { StyleSheet, Text, TextInput } from 'react-native'
import { color, font, leading, sans } from '../../theme/theme'
import { BottomSheet } from '../BottomSheet'
import { FormSheetBar } from '../compose/FormSheetBar'
import { failureText } from '../compose/failure-text'
import { InsetGroup, insetRow } from '../InsetGroup'
import { FIELD_RESET } from './detail-metrics'

/**
 * One line of text, asked for from a sheet [POD-724].
 *
 * The desktop reaches for `window.prompt` when it flags a task for a human. There
 * is no such thing on a phone, and inventing a full-screen form for one optional
 * sentence would be heavier than the decision it serves — so this is the shared
 * {@link BottomSheet} with an iOS sheet bar (Cancel, title, confirm) over one
 * inset-grouped field. Empty is a legitimate answer: flagging with no question
 * is what the desktop does when the operator dismisses the prompt's text, and
 * the confirm stays enabled to say so.
 *
 * With `submit`, the sheet waits for the answer: a request that fails says why
 * under the field and the text is still in it. `onConfirm` closes at once.
 */
export function PromptSheet({
  visible,
  title,
  hint,
  placeholder,
  confirmLabel,
  initialValue = '',
  preserveEdits = false,
  multiline = true,
  required = false,
  onConfirm,
  submit,
  onClose,
}: {
  visible: boolean
  title: string
  hint?: string
  placeholder: string
  confirmLabel: string
  /** Seed editable prompts such as Rename; omitted for compose-new prompts. */
  initialValue?: string
  /** Live record updates may reseed untouched text, but keep the operator's draft. */
  preserveEdits?: boolean
  multiline?: boolean
  /** An empty field has nothing to send (a comment, a sub-task's title). */
  required?: boolean
  onConfirm: (value: string) => void
  submit?: (value: string) => Promise<unknown>
  onClose: () => void
}) {
  const [value, setValue] = useState(initialValue)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  // A reopened compose prompt must not carry its prior text; an edit prompt
  // starts from the current value each time it opens. Seed synchronously
  // during render (not in an effect) so the first committed frame already
  // shows the seeded text: an effect leaves one empty frame that a fast
  // confirm — autofill, a test driver, a double-tap — can observe and submit.
  const [seed, setSeed] = useState({ visible, initial: initialValue })
  if (visible && (!seed.visible || seed.initial !== initialValue)) {
    setSeed({ visible: true, initial: initialValue })
    if (!seed.visible) setFailed(null)
    if (!seed.visible || !preserveEdits || value === seed.initial) setValue(initialValue)
  } else if (visible !== seed.visible) {
    setSeed({ visible, initial: initialValue })
  }

  const ready = !busy && (!required || value.trim().length > 0)
  const confirm = async () => {
    if (!ready) return
    if (!submit) {
      onClose()
      onConfirm(value.trim())
      return
    }
    setBusy(true)
    setFailed(null)
    try {
      await submit(value.trim())
      onClose()
    } catch (cause) {
      setFailed(failureText(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      mode="fit"
      grouped
      contentStyle={styles.content}
      head={
        <FormSheetBar
          title={title}
          confirmLabel={confirmLabel}
          canConfirm={!required || value.trim().length > 0}
          busy={busy}
          onCancel={onClose}
          onConfirm={() => void confirm()}
        />
      }
    >
      <InsetGroup
        footer={
          failed ? (
            <Text accessibilityRole="alert" style={insetRow.footerError}>
              Not sent. {failed}
            </Text>
          ) : (
            hint
          )
        }
      >
        <TextInput
          value={value}
          onChangeText={setValue}
          accessibilityLabel={title}
          placeholder={placeholder}
          placeholderTextColor={color.textFaint}
          multiline={multiline}
          autoFocus
          returnKeyType={multiline ? 'default' : 'done'}
          editable={!busy}
          onSubmitEditing={multiline ? undefined : () => void confirm()}
          clearButtonMode={multiline ? 'never' : 'while-editing'}
          style={[styles.field, FIELD_RESET, multiline ? styles.multiline : styles.singleLine]}
        />
      </InsetGroup>
    </BottomSheet>
  )
}

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: 16,
    paddingTop: 4,
    paddingBottom: 8,
  },
  field: {
    ...sans(400),
    color: color.text,
    fontSize: font.body,
    paddingHorizontal: 12,
  },
  singleLine: { minHeight: 44, paddingVertical: 10 },
  multiline: {
    minHeight: 96,
    lineHeight: leading(font.body, 'prose'),
    textAlignVertical: 'top',
    paddingTop: 11,
    paddingBottom: 11,
  },
})
