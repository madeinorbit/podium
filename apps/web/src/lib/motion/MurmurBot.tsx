/**
 * THE CONCERTMASTER'S MARK (POD-7527): a small bot face whose eyes do what the
 * murmur beside it says, instead of the working mark's lit braille cell.
 *
 * The working mark is the system thinking. This is one agent, the person's
 * Concertmaster, so it gets a face. It stays an instrument glyph rather than a
 * mascot: one stroke weight, the same live blue as the working mark, no fill
 * colour of its own, and no motion beyond where its eyes are looking.
 *
 * MOTION IS GAZE. Each live gesture moves only the eyes, as a person's would
 * while doing that thing: they read along lines, dart while searching, look
 * down while writing, follow output while a command runs, glance aside to a
 * helper, and look up between thoughts. Nothing pulses, glows or breathes
 * (DESIGN.md, Agent State Grammar). The gestures that are not work are poses
 * held perfectly still: eyes up at the reader while waiting, closed at rest,
 * lowered when stopped. Only the live gestures move, so the mark keeps the
 * system's rule that perpetual motion means an agent is computing; under
 * reduced motion every gesture is a still pose.
 */
import type { MurmurGesture, MurmurTone } from '@podium/client-core/values'
import { type JSX, memo } from 'react'
import { cn } from '@/lib/utils'
import './murmur-bot.css'

function MurmurBotFace({
  gesture,
  tone,
  size = 22,
  className,
}: {
  gesture: MurmurGesture
  tone: MurmurTone
  /** Square box in px. */
  size?: number
  className?: string
}): JSX.Element {
  return (
    <svg
      className={cn('murmur-bot', className)}
      data-gesture={gesture}
      data-tone={tone}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      <path className="mb-line" d="M12 7.2V4.4" />
      <circle className="mb-tip" cx="12" cy="3.2" r="1.45" />
      <path className="mb-line" d="M3.6 12.4H2.4v3.4h1.2M20.4 12.4h1.2v3.4h-1.2" />
      <rect className="mb-head" x="3.6" y="7.2" width="16.8" height="13" rx="4.4" />
      <g className="mb-gaze">
        <g className="mb-lids">
          <rect className="mb-eye" x="7.7" y="11.5" width="2.5" height="3.4" rx="1.25" />
          <rect className="mb-eye" x="13.8" y="11.5" width="2.5" height="3.4" rx="1.25" />
        </g>
      </g>
      <rect className="mb-mouth" x="10.4" y="17.1" width="3.2" height="1.1" rx="0.55" />
    </svg>
  )
}

/** Re-renders only when the gesture or tone changes, so the gaze never restarts mid-look. */
export const MurmurBot = memo(MurmurBotFace)
MurmurBot.displayName = 'MurmurBot'
