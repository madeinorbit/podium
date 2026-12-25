/**
 * HAND A FILE TO THE PHONE FROM A WEB PAGE.
 *
 * Opening the file's address leaves the installed app and its sign-in, so the
 * bytes are fetched here and given to the system share sheet, which can also
 * save them. A browser without file sharing downloads the file instead.
 *
 * Safari allows the share sheet only shortly after a tap. When the fetch took
 * longer than that the answer is `tap-again`: the caller keeps the file and the
 * next tap opens the sheet at once.
 */
export type ShareFileResult = 'shared' | 'saved' | 'cancelled' | 'tap-again'

export async function shareFile(file: File): Promise<ShareFileResult> {
  if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file] })
      return 'shared'
    } catch (error) {
      const name = error instanceof Error ? error.name : ''
      if (name === 'AbortError') return 'cancelled'
      if (name === 'NotAllowedError') return 'tap-again'
    }
  }
  const url = URL.createObjectURL(file)
  const link = document.createElement('a')
  link.href = url
  link.download = file.name
  document.body.appendChild(link)
  link.click()
  link.remove()
  // The download reads the address after this call returns.
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
  return 'saved'
}
