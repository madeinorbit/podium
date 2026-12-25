import { Platform } from 'react-native'

/**
 * Whether a message's words can be selected where they stand.
 *
 * With a mouse, yes. Under a finger the long press that starts the browser's
 * selection is the one that opens the message menu, and both used to happen at
 * once; there the menu wins and its "Select text" shows the words in a sheet of
 * their own, as the iOS app does.
 */
export function selectsInPlace(): boolean {
  if (Platform.OS === 'ios') return false
  if (Platform.OS !== 'web') return true
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
  return !window.matchMedia('(pointer: coarse)').matches
}
