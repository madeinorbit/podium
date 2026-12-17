import { THOUGHT_LABEL } from '@podium/client-core/values'

/**
 * THE AGENT'S RECORDED THINKING, AS THE CHAT DRAWS IT (POD-9052): one plain
 * line among the turn's work, never a message. It does not open; reading the
 * thought is a later change.
 */
export function ThoughtLine({ index }: { index?: number | undefined }) {
  return (
    <div
      className="work-line thought-line min-w-0"
      data-block={index !== undefined && index >= 0 ? index : undefined}
      data-testid="thought-line"
    >
      <div className="work-line-row">
        <span className="work-line-glyph" aria-hidden="true" />
        <span className="work-line-phrase">{THOUGHT_LABEL}</span>
      </div>
    </div>
  )
}
