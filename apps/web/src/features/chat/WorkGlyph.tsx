import type { TranscriptItem } from '@podium/model/browser'
import { AlignLeft, Brain, FileText, Mail, Terminal } from 'lucide-react'

/** Activity keeps its kind when it settles; only failures change its ink. */
export function WorkGlyph({
  item,
  stretch = false,
  mail = false,
}: {
  item?: TranscriptItem
  stretch?: boolean
  mail?: boolean
}) {
  const Glyph = stretch
    ? AlignLeft
    : item?.role === 'thinking'
      ? Brain
      : mail || item?.role === 'user'
        ? Mail
        : item?.toolExecution?.inputs?.length || item?.toolName === 'Bash'
          ? Terminal
          : FileText
  return <Glyph size={15} strokeWidth={1.5} aria-hidden="true" />
}
