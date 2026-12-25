import type { CSSProperties, ReactNode } from 'react'
import { useAppViewportHeight } from '../hooks/useAppViewportHeight'
import { APP_MAX_WIDTH } from '../lib/app-width'
import { color } from '../theme/theme'

/**
 * Pin Expo web to the visual viewport (see {@link useAppViewportHeight}), and
 * hold it to a phone's column on a wide window: a tablet, a phone on its side
 * or a desktop browser that opened `/mobile` gets the same page, centred, not
 * rows stretched across the glass (POD-9238). On its side a phone's notch then
 * falls outside the column too.
 */
export function VisualViewportRoot({ children }: { children: ReactNode }) {
  const height = useAppViewportHeight()
  const style = {
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    maxWidth: APP_MAX_WIDTH,
    marginLeft: 'auto',
    marginRight: 'auto',
    height,
    minHeight: height,
    maxHeight: height,
    position: 'relative',
    overflow: 'hidden',
    backgroundColor: color.bg,
  } satisfies CSSProperties

  return (
    <div data-mobile-visual-viewport-root style={style}>
      {children}
    </div>
  )
}
