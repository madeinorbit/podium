/**
 * WHERE MEDIA COMES FROM, ON THE WEB — the platform the phone app actually
 * ships on today (`/mobile`, PWA).
 *
 * Three routes into one prompt, matching what the desktop composer has had
 * since POD-405: the clipboard `paste` event, a drop on the field, and the file
 * dialog. All three land in the same place, so a screenshot from the iOS share
 * sheet, a photo dragged from Files, and a PDF picked from Drive are the same
 * kind of object by the time the composer sees them.
 *
 * IMAGES ARE NOT THE POINT, only the first case (POD-1203, same reasoning as
 * the desktop's): the harness reads an attachment by absolute path, and a path
 * to a PDF is as readable as a path to a screenshot. The only mime test here
 * decides whether a chip can show a THUMBNAIL.
 *
 * See `./composer-media.ts` for the native half.
 */
import {
  type AttachmentReadSource,
  MAX_ATTACHMENTS_PER_PICK,
  readAttachmentsSequentially,
} from './composer-media-limits'
import type { MediaPickKind, PickedFile } from './composer-media-types'

export type { PickedFile } from './composer-media-types'

const readDataUrl = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(new Error('the browser refused it'))
    reader.readAsDataURL(file)
  })

/**
 * Reads the files one after another under the native app's limits. The size is
 * checked before any byte is read: a phone page that loads a large video into
 * memory is a page the browser reloads. A refused or unreadable file keeps a
 * chip that says why.
 */
async function readAll(files: readonly File[]): Promise<PickedFile[]> {
  const kept = files.slice(0, MAX_ATTACHMENTS_PER_PICK)
  const urls = new Map<AttachmentReadSource, string>()
  const sources = files.map(
    (file): AttachmentReadSource => ({
      uri: '',
      name: file.name || 'pasted-file',
      mimeType: file.type || 'application/octet-stream',
      previewUri: '',
      size: file.size,
    }),
  )
  const read = await readAttachmentsSequentially(sources, {
    sizeOf: async (source) => source.size,
    base64Of: async (source) => {
      const url = await readDataUrl(kept[sources.indexOf(source)] as File)
      urls.set(source, url)
      return url.includes(',') ? (url.split(',')[1] ?? '') : url
    },
  })
  return read.map((file, index) => {
    const source = sources[index]
    const url = source && urls.get(source)
    return url && file.mimeType.startsWith('image/') ? { ...file, previewUri: url } : file
  })
}

export const canPickFiles = true

/** Opens the browser's file dialog; answers the chosen files, not yet read. */
function chooseWebFiles(options?: { accept?: string; capture?: string }): Promise<File[]> {
  if (typeof document === 'undefined') return Promise.resolve([])
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    if (options?.accept) input.accept = options.accept
    if (options?.capture) input.setAttribute('capture', options.capture)
    input.style.display = 'none'
    // `change` never fires on a dismissed dialog; `cancel` does.
    const finish = (files: FileList | null) => {
      input.remove()
      resolve(files ? Array.from(files) : [])
    }
    input.addEventListener('change', () => finish(input.files), { once: true })
    input.addEventListener('cancel', () => finish(null), { once: true })
    document.body.appendChild(input)
    input.click()
  })
}

const DIALOGS = {
  files: undefined,
  documents: undefined,
  photos: { accept: 'image/*' },
  camera: { accept: 'image/*', capture: 'environment' },
}

/**
 * Open a picker now and hand back the read. A browser opens a file dialog only during the tap:
 * asked later, from behind a running upload, it opens nothing and never answers. The bytes are
 * still read only when the returned source's turn comes.
 */
export function startPick(kind: MediaPickKind): () => Promise<PickedFile[]> {
  const chosen = chooseWebFiles(DIALOGS[kind])
  return async () => readAll(await chosen)
}

/** True when this transfer carries FILES rather than only text. Copied prose
 *  arrives as `'string'` items and must fall through to the field untouched —
 *  a paste of words is still a paste of words. */
function hasFiles(items: DataTransferItemList | undefined | null): boolean {
  if (!items) return false
  for (let i = 0; i < items.length; i++) {
    if (items[i]?.kind === 'file') return true
  }
  return false
}

function filesOf(transfer: DataTransfer | null): File[] {
  if (!transfer) return []
  const items = transfer.items
  if (!items) return Array.from(transfer.files ?? [])
  const files: File[] = []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (item?.kind !== 'file') continue
    const file = item.getAsFile()
    if (file) files.push(file)
  }
  return files
}

/**
 * Wire the composer's own text node for paste and drop.
 *
 * The node is react-native-web's `<textarea>`: its RN ref IS the host element,
 * with RN's imperative methods hung off it (the same fact `composer-measure.web`
 * relies on). Attaching here rather than at the document keeps a paste into the
 * PROMPT distinct from a paste anywhere else on the page.
 */
export function onMediaPaste(
  node: unknown,
  handler: (files: PickedFile[]) => void,
  fromSource?: (source: () => Promise<PickedFile[]>) => void,
): () => void {
  const el = node as HTMLElement | null
  if (!el || typeof el.addEventListener !== 'function') return () => {}

  const acceptTransfer = (transfer: DataTransfer | null) => {
    const files = filesOf(transfer)
    const read = () => readAll(files)
    if (fromSource) fromSource(read)
    else void read().then(handler)
  }

  const onPaste = (event: Event) => {
    const clipboard = (event as ClipboardEvent).clipboardData
    if (!hasFiles(clipboard?.items)) return
    event.preventDefault()
    acceptTransfer(clipboard)
  }
  const onDragOver = (event: Event) => {
    if (hasFiles((event as DragEvent).dataTransfer?.items)) event.preventDefault()
  }
  const onDrop = (event: Event) => {
    const transfer = (event as DragEvent).dataTransfer
    if (!hasFiles(transfer?.items)) return
    event.preventDefault()
    acceptTransfer(transfer)
  }

  el.addEventListener('paste', onPaste)
  el.addEventListener('dragover', onDragOver)
  el.addEventListener('drop', onDrop)
  return () => {
    el.removeEventListener('paste', onPaste)
    el.removeEventListener('dragover', onDragOver)
    el.removeEventListener('drop', onDrop)
  }
}

/** The browser's paste event already covers this; a second "paste" control
 *  beside it would be two names for one gesture. */
export const canPasteMedia = false

export async function pasteMedia(): Promise<PickedFile[]> {
  return []
}
