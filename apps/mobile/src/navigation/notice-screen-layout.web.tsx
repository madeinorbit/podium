import { router } from 'expo-router'
import { type CSSProperties, type ReactElement, type ReactNode, useEffect, useRef } from 'react'
import { PhoneErrorBoundary } from '../client/PhoneErrorBoundary'
import { useProjectionFocus } from '../client/projection-focus'
import { MOBILE_HOME } from '../lib/navigation'
import { ContentActivity } from '../lib/visible-content'

/**
 * What every phone web screen stands in. The route owns coverage, as on native;
 * the website adds two things its navigator leaves out (POD-9238):
 *
 *  - a covered screen is INERT. The navigator only hides it from screen readers
 *    and pointers, so Tab walked through every page below the open one.
 *  - a crash stays in its screen. The screens and tabs around it live on, and
 *    the person can go back to Work.
 */
export function noticeScreenLayout({ children }: { children: ReactElement }) {
  return (
    <ContentActivity>
      <PageRegion>
        <PhoneErrorBoundary onHome={() => router.replace(MOBILE_HOME)}>
          {children}
        </PhoneErrorBoundary>
      </PageRegion>
    </ContentActivity>
  )
}

const fill = {
  display: 'flex',
  flexDirection: 'column',
  flex: 1,
  minHeight: 0,
  minWidth: 0,
} satisfies CSSProperties

const isField = (element: Element) => element.matches('input, textarea, select')

function PageRegion({ children }: { children: ReactNode }) {
  const focused = useProjectionFocus()
  const region = useRef<HTMLDivElement>(null)
  const last = useRef<HTMLElement | null>(null)
  const opened = useRef(false)

  useEffect(() => {
    const node = region.current
    if (!node) return
    const remember = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && event.target !== node) last.current = event.target
    }
    node.addEventListener('focusin', remember)
    return () => node.removeEventListener('focusin', remember)
  }, [])

  /**
   * FOCUS FOLLOWS THE PAGE. Making a page inert drops the focus it held onto the
   * body, so a keyboard or a screen reader started again at the top of the
   * document. A page that comes to the front takes it: back on the control that
   * was left, or the page itself. Never a text field, which would raise the
   * keyboard, and never over focus the page has already placed.
   */
  useEffect(() => {
    if (!focused) return
    // The first page of a launch has nothing to take focus from.
    const launching =
      !opened.current && document.querySelector('[data-page-region][inert]') === null
    opened.current = true
    if (launching) return
    // Next frame: the page this one covers turns inert in the same navigation,
    // and only then is its focus free to take.
    const frame = requestAnimationFrame(() => {
      const node = region.current
      const active = document.activeElement
      if (!node || (active && active !== document.body && !active.closest('[inert]'))) return
      const back = last.current
      const target = back?.isConnected && !isField(back) ? back : node
      target.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [focused])

  return (
    <div
      ref={region}
      data-page-region=""
      data-focus-ring="none"
      tabIndex={-1}
      inert={!focused}
      style={fill}
    >
      {children}
    </div>
  )
}
