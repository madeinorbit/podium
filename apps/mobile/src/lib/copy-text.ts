import * as Clipboard from 'expo-clipboard'
import { Platform } from 'react-native'

/** Puts text on the clipboard and says whether it got there, so a control never
 *  claims a copy that did not happen (a page on a plain http address has only
 *  the browser's old copy command, which can refuse). */
export async function copyText(text: string): Promise<boolean> {
  try {
    return (await Clipboard.setStringAsync(text)) !== false
  } catch {
    return false
  }
}

/**
 * Copies a text that has to be read first. Safari allows a clipboard write only
 * inside the tap, so on the web the tap hands over a promised item, the way the
 * desktop app does; elsewhere the text is read and then copied.
 */
export async function copyTextLater(read: () => Promise<string>): Promise<boolean> {
  if (
    Platform.OS === 'web' &&
    typeof ClipboardItem !== 'undefined' &&
    typeof navigator.clipboard?.write === 'function'
  ) {
    try {
      const blob = read().then((text) => new Blob([text], { type: 'text/plain' }))
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])
      return true
    } catch {
      return false
    }
  }
  try {
    return await copyText(await read())
  } catch {
    return false
  }
}
