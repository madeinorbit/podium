import { boundedArray, WIRE_ANSWER_LIST_MAX } from '@podium/model'
import { z } from 'zod'

/**
 * THIS DAEMON CHECKS A ROOT AGAINST ITS REPOSITORY ON DISK (POD-7503).
 *
 * The server matches a caller's root against the registered repositories as
 * text; a symlink inside a repository passes that match and points anywhere.
 * A daemon offering this resolves `repoRoot` and the root and refuses a root
 * outside the repository, on root-addressed file requests and on repo ops that
 * carry `repoRoot`, and refuses a listing without `repoRoot`. An older daemon
 * drops the field unseen, so the server sends root-addressed file and repo-op
 * requests only to a daemon that accepted this.
 */
export const CAP_REPO_ROOT_CHECK = 'files.repoRoot.v1'

export const FileReadAnswer = z.object({
  ok: z.boolean(),
  path: z.string(),
  content: z.string().optional(),
  /** `${mtimeMs}:${size}` snapshot, echoed back on write to detect conflicts. */
  baseHash: z.string().optional(),
  tooLarge: z.boolean().optional(),
  binary: z.boolean().optional(),
  error: z.string().optional(),
})
export type FileReadAnswer = z.infer<typeof FileReadAnswer>

/** Text reads keep the file viewer's existing 2 MiB limit, within the 4 MiB query cap. */
export const FILE_READ_MAX_BYTES = 2 * 1024 * 1024
export const FILE_READ_TOO_LARGE = 'File is too large to show (max 2 MiB).'

export const DirEntry = z.object({ name: z.string(), isDir: z.boolean() })
export type DirEntry = z.infer<typeof DirEntry>

/** A folder's entries: the answer of the `file.list` machine query (POD-8024). */
export const DirListAnswer = z.object({
  ok: z.boolean(),
  /** The resolved directory that was listed (realpath of the request path). */
  path: z.string(),
  entries: boundedArray(DirEntry, WIRE_ANSWER_LIST_MAX).default([]),
  error: z.string().optional(),
})
export type DirListAnswer = z.infer<typeof DirListAnswer>

/** The types a daemon may report and the raw file routes may emit. */
const ASSET_CONTENT_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  tsv: 'text/tab-separated-values; charset=utf-8',
  pdf: 'application/pdf',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
}

export function assetTypeForExtension(ext: string): string | undefined {
  return Object.hasOwn(ASSET_CONTENT_TYPES, ext) ? ASSET_CONTENT_TYPES[ext] : undefined
}

// The daemon sniffs unlisted files for binary data. Artifact snapshots also
// distinguish Markdown from plain text. Never reflect supplied MIME parameters.
const assetTypes = new Map(
  [
    ...Object.values(ASSET_CONTENT_TYPES),
    'application/octet-stream',
    'text/markdown; charset=utf-8',
  ].map((type) => [type.split(';', 1)[0], type] as const),
)

export function canonicalAssetType(value: string): string | undefined {
  return assetTypes.get(value.split(';', 1)[0]?.trim().toLowerCase())
}
