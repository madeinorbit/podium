import { useEffect } from 'react'
import { useProjectionFocus } from '../client/projection-focus'

/**
 * Name the browser tab, its history entries and the page a screen reader lands
 * on after the screen in front (POD-9238). Expo Router turns the navigator's own
 * titles off, so every page was called "Podium Mobile". Covered screens stay
 * mounted, so only the focused one writes.
 */
export function useScreenTitle(title: string | undefined): void {
  const focused = useProjectionFocus()
  useEffect(() => {
    if (focused) document.title = title ? `${title} · Podium` : 'Podium'
  }, [focused, title])
}
