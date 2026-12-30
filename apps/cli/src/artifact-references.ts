import { lstat, readFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { ARTIFACT_FILE_COUNT_CAP } from '@podium/model'

/** What a page loads or links to; anything else beside it stays where it is. */
const PAGE_FILE =
  /\.(?:html?|css|m?js|json|map|csv|tsv|txt|md|svg|png|jpe?g|gif|webp|avif|bmp|ico|pdf|woff2?|ttf|otf|mp4|webm|mov|m4v|ogv|mp3|wav|ogg|m4a|aac|flac|wasm)$/i
/** A page or stylesheet larger than this is attached without being searched. */
const SEARCHED_BYTES = 16 * 1024 * 1024

/** The local addresses in a page or stylesheet, as written, without query and fragment. */
export function localReferences(text: string, kind: 'html' | 'css'): string[] {
  const found: string[] = []
  if (kind === 'html') {
    // Script text is no markup: a tag it builds from strings names no file.
    const markup = text.replace(/(<script\b[^>]*>)[\s\S]*?<\/script>/gi, '$1')
    for (const tag of markup.matchAll(/<[a-z][^>]*>/gi)) {
      for (const attribute of tag[0].matchAll(
        /\s(?:src|href|poster|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi,
      ))
        found.push(attribute[1] ?? attribute[2] ?? attribute[3] ?? '')
      const srcset = /\ssrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag[0])
      for (const candidate of (srcset?.[1] ?? srcset?.[2] ?? '').split(','))
        found.push(candidate.trim().split(/\s+/)[0] ?? '')
    }
  }
  for (const match of text.matchAll(/url\(\s*['"]?([^'")]+)/gi)) found.push(match[1] ?? '')
  if (kind === 'css')
    for (const match of text.matchAll(/@import\s+['"]([^'"]+)/gi)) found.push(match[1] ?? '')
  return found
    .map((address) => address.trim().replace(/[?#].*$/s, ''))
    .filter((address) => address && !/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(address))
}

/**
 * The files a page needs beside it (POD-9493): what it and its pages and styles name with a local
 * address, inside the page's own folder. An agent that attaches `report.html` means the report,
 * pictures and scripts included; alone, the page arrived broken.
 *
 * Never a hidden file, a link or anything above the folder. A name without a file is left out:
 * the page was already missing it.
 */
export async function filesOfPage(page: string): Promise<string[]> {
  const folder = dirname(page)
  const files = new Set<string>()
  const open = [page]
  for (let current = open.shift(); current !== undefined; current = open.shift()) {
    const kind = /\.html?$/i.test(current) ? 'html' : /\.css$/i.test(current) ? 'css' : undefined
    if (!kind || (await lstat(current)).size > SEARCHED_BYTES) continue
    for (const address of localReferences(await readFile(current, 'utf8'), kind)) {
      let written: string
      try {
        written = decodeURIComponent(address)
      } catch {
        continue
      }
      const file = written.startsWith('/') ? join(folder, written) : join(dirname(current), written)
      const inside = relative(folder, file)
      if (!PAGE_FILE.test(file) || file === page || files.has(file)) continue
      if (inside.split(sep).some((part) => part.startsWith('.') || part === 'node_modules'))
        continue
      const info = await lstat(file).catch(() => undefined)
      if (!info?.isFile()) continue
      if (files.size + 1 >= ARTIFACT_FILE_COUNT_CAP) return [...files]
      files.add(file)
      open.push(file)
    }
  }
  return [...files].sort()
}
