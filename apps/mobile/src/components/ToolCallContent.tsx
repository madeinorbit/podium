import {
  type ChatBlock,
  previewText,
  resolveToolEdit,
  toolEditLines,
  toolVerdict,
} from '@podium/client-core/values'
import { useContext } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { color, mono, radius, sans, space } from '../theme/theme'
import { LongOutputSession, LongOutputView, useBodyFetch } from './LongOutputView'

const PREVIEW_LINES = 6
const PREVIEW_LINE_CHARACTERS = 160
const PREVIEW_CHARACTERS = PREVIEW_LINES * PREVIEW_LINE_CHARACTERS

/** The recorded output or edit, capped only in the inline preview. */
export function ToolCallContent({
  block,
  preview = false,
}: {
  block: ChatBlock
  preview?: boolean
}) {
  const { item } = block
  const edit = resolveToolEdit(item)
  const result = block.result ?? item.toolResult
  const input = item.toolInput ?? item.toolInputJson
  const diff = edit
    ? toolEditLines(edit, preview ? PREVIEW_LINES : Number.POSITIVE_INFINITY)
    : undefined
  const output = result ?? 'No output recorded.'
  const sessionId = useContext(LongOutputSession)
  const fetcher = useBodyFetch()
  const longOutput = item.toolExecution?.output
  const tail = longOutput?.tail
  return (
    <View style={styles.content}>
      {!preview && edit && result && toolVerdict(result, item.toolEffects) === 'err' ? (
        <Text selectable style={[styles.output, styles.removed]}>
          {result}
        </Text>
      ) : null}
      {!preview && input && !edit ? (
        <>
          <Text style={styles.label}>Input</Text>
          <Text selectable style={styles.output}>
            {input}
          </Text>
          <Text style={styles.label}>Output</Text>
        </>
      ) : null}
      {diff ? (
        <Text
          testID={preview ? 'tool-call-diff-preview' : undefined}
          selectable={!preview}
          numberOfLines={preview ? PREVIEW_LINES : undefined}
          ellipsizeMode="tail"
          style={styles.output}
        >
          {(preview ? diff.lines.slice(0, PREVIEW_LINES) : diff.lines).map((line, index) => (
            <Text
              // biome-ignore lint/suspicious/noArrayIndexKey: diff lines have positional identity.
              key={index}
              style={
                line.kind === 'add'
                  ? styles.added
                  : line.kind === 'del'
                    ? styles.removed
                    : undefined
              }
            >
              {`${line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : line.kind === 'hunk' ? '@@ ' : ' '}${preview ? line.text.slice(0, PREVIEW_LINE_CHARACTERS) : line.text}\n`}
            </Text>
          ))}
          {!preview && diff.omitted > 0 ? `${diff.omitted} more lines were not recorded.` : null}
        </Text>
      ) : !preview && longOutput?.body && sessionId ? (
        // A long output: first and last lines, the whole read on demand (POD-9059).
        <LongOutputView
          sessionId={sessionId}
          body={longOutput.body}
          head={result ?? ''}
          tail={tail}
          fetcher={fetcher}
        />
      ) : (
        <Text
          testID={preview ? 'tool-call-output-preview' : undefined}
          selectable={!preview}
          numberOfLines={preview ? PREVIEW_LINES : undefined}
          ellipsizeMode="tail"
          style={styles.output}
        >
          {preview
            ? output.slice(0, PREVIEW_CHARACTERS).split('\n', PREVIEW_LINES).join('\n')
            : tail
              ? previewText(output, tail)
              : output}
        </Text>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  content: {
    backgroundColor: color.quaternaryFill,
    borderRadius: radius.control,
    padding: space.sm,
    gap: space.sm,
  },
  label: { ...sans(600), color: color.textDim, fontSize: 13, lineHeight: 16 },
  output: { ...mono(400), color: color.textDim, fontSize: 12, lineHeight: 16 },
  added: { color: color.workingText },
  removed: { color: color.dangerText },
})
