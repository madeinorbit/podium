import type { AlertButton, AlertOptions } from 'react-native'

export interface WebAlert {
  id: number
  title: string
  message?: string
  buttons: readonly AlertButton[]
  /** What Escape, Back and a tap beside the dialog do; undefined keeps it open. */
  dismiss?: () => void
}

/**
 * `Alert.alert` on the phone website (POD-9238).
 *
 * react-native-web ships `Alert.alert` as an empty function. Every confirmation
 * and every failure said through it was silent there: Log out with unsynced
 * changes did nothing at all, and a refused server switch looked like a dead
 * row. The calls stay as they are; this is what they reach. Alerts queue, as on
 * iOS, and the first one is drawn by `WebAlertHost`.
 */
let queue: readonly WebAlert[] = []
let nextId = 0
const listeners = new Set<() => void>()

function publish(next: readonly WebAlert[]): void {
  queue = next
  for (const listener of [...listeners]) listener()
}

export const currentWebAlert = (): WebAlert | undefined => queue[0]

export function subscribeWebAlerts(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function closeWebAlert(id: number, then?: () => void): void {
  if (!queue.some((alert) => alert.id === id)) return // A second tap on the same button.
  publish(queue.filter((alert) => alert.id !== id))
  then?.()
}

export function showWebAlert(
  title: string,
  message?: string,
  buttons?: AlertButton[],
  options?: AlertOptions,
): void {
  const actions = buttons?.length ? buttons : [{ text: 'OK', style: 'cancel' as const }]
  const cancel =
    actions.find((button) => button.style === 'cancel') ??
    (actions.length === 1 ? actions[0] : undefined)
  const dismiss = cancel
    ? () => cancel.onPress?.()
    : options?.cancelable
      ? () => options.onDismiss?.()
      : undefined
  nextId += 1
  publish([
    ...queue,
    {
      id: nextId,
      title,
      ...(message ? { message } : {}),
      buttons: actions,
      ...(dismiss ? { dismiss } : {}),
    },
  ])
}
