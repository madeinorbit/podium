import type { TranscriptItem } from '@podium/model'

// A frozen workflow replay, not live account data. Its 40 interleaved calls and
// notes match the largest run in the saved Find investigation. Four copies
// exercise growth without changing the mix or making native timing claims.
const commands = [
  'git status --short',
  "rg -n 'scrollToIndex|positionOfKey' apps/mobile/src/components",
  'cat apps/mobile/src/components/TranscriptViewport.types.ts',
  'git diff -- apps/mobile/src/components/TranscriptList.tsx',
  'bun run test:file -- apps/mobile/src/lib/transcript-feed.test.ts',
  'bun run lint:public-emails',
  "python3 - <<'PY'\nimport json\nfrom pathlib import Path\nrows = json.loads(Path('/tmp/example-history.json').read_text())\nfor row in rows:\n    if row.get('role') == 'tool':\n        print(row['id'], len(row.get('toolResult', '')))\nPY",
  'bun run test:file -- apps/mobile/src/components/TranscriptList.murmur.test.tsx',
  'git diff --check',
  'git log -5 --oneline',
] as const

export const frozenWorkRun: readonly TranscriptItem[] = Object.freeze(
  Array.from({ length: 20 }, (_, at) => [
    Object.freeze({
      id: `call-${at}`,
      role: 'tool' as const,
      text: '',
      ts: new Date(Date.UTC(2026, 10, 10, 10, 0, at * 3)).toISOString(),
      toolName: 'Bash',
      toolUseId: `use-${at}`,
      toolInput: commands[at % commands.length],
      toolResult: `Recorded output ${at}\n${'A representative source line and validation result.\n'.repeat(32)}`,
      durationMs: 120 + at * 17,
    }),
    Object.freeze({
      id: `note-${at}`,
      role: 'user' as const,
      text: `[podium message msg_${at} · from issue:POD-100 · to issue:POD-101]\nValidation step ${at} is recorded. Keep the work run in sequence.\n[end podium message msg_${at}]`,
      ts: new Date(Date.UTC(2026, 10, 10, 10, 0, at * 3 + 1)).toISOString(),
    }),
  ]).flat(),
)

export function workRunReplay(scale: number): TranscriptItem[] {
  return Array.from({ length: scale }, (_, copy) =>
    frozenWorkRun.map((item) => ({
      ...item,
      id: `${copy}:${item.id}`,
      toolUseId: item.toolUseId ? `${copy}:${item.toolUseId}` : undefined,
      text: item.text.replaceAll('msg_', `msg_${copy}_`),
    })),
  ).flat()
}
