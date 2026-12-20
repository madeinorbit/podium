import { type BlobStore, blobKey } from '@podium/blob-store'
import { DirectoryPackage } from '../workspace-package/directory'
import { type PartEntry, sha256Hex } from '../workspace-package/format'
import { TRANSFER_FAILURE_CODES, transferFailure } from './errors'

const failed = (message: string) => transferFailure(TRANSFER_FAILURE_CODES.SNAPSHOT_FAILED, message)

/**
 * The move holds the portable file write fence from before export through upload. Only rows
 * and the manifest need disk space here. Every attempt reads a file range afresh and checks
 * it against that same manifest, even when resuming in the middle of a part.
 */
export class SourcePackage extends DirectoryPackage {
  readonly fileParts = 'source'

  constructor(
    dir: string,
    private readonly files: BlobStore,
  ) {
    super(dir)
  }

  async manifestBytes(digest: string): Promise<Uint8Array> {
    const bytes = await this.readManifest()
    if (!bytes || sha256Hex(bytes) !== digest) {
      throw failed('the workspace package manifest is missing or changed since export')
    }
    return bytes
  }

  async readForUpload(part: PartEntry): Promise<Uint8Array> {
    if (part.kind === 'rows') {
      const bytes = await this.readPart(part.index)
      if (!bytes || bytes.byteLength !== part.bytes || sha256Hex(bytes) !== part.sha256) {
        throw failed(`workspace rows part ${part.index} is missing or changed since export`)
      }
      return bytes
    }
    const file = await this.files.get(blobKey(part.key), {
      offset: part.offset,
      length: part.bytes,
    })
    if (!file) throw failed(`source file ${part.key} disappeared after export`)
    const bytes = new Uint8Array(await new Response(file.body).arrayBuffer())
    if (
      file.size !== part.size ||
      bytes.byteLength !== part.bytes ||
      sha256Hex(bytes) !== part.sha256
    ) {
      throw failed(`source file ${part.key} changed after export (part ${part.index})`)
    }
    return bytes
  }
}
