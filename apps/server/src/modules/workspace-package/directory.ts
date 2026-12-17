/**
 * A WORKSPACE PACKAGE AS A FOLDER (POD-9039): `manifest.json` and `parts/NNNNNN`, for the
 * development CLI (`apps/server/scripts/workspace-package.ts`) and the tests. Each file is
 * written to a temporary name and renamed, so a part a killed writer left is never half there.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { MANIFEST_NAME, type PackageReader, type PackageWriter, partName } from './package-io'

export class DirectoryPackage implements PackageWriter, PackageReader {
  constructor(private readonly root: string) {}

  private async write(name: string, bytes: Uint8Array): Promise<void> {
    const path = join(this.root, name)
    await mkdir(dirname(path), { recursive: true })
    const temporary = `${path}.partial`
    await writeFile(temporary, bytes)
    await rename(temporary, path)
  }

  private async read(name: string): Promise<Uint8Array | undefined> {
    try {
      return new Uint8Array(await readFile(join(this.root, name)))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  async writePart(index: number, bytes: Uint8Array): Promise<void> {
    await this.write(partName(index), bytes)
  }

  async writeManifest(bytes: Uint8Array): Promise<void> {
    await this.write(MANIFEST_NAME, bytes)
  }

  async readManifest(): Promise<Uint8Array | undefined> {
    return await this.read(MANIFEST_NAME)
  }

  async readPart(index: number): Promise<Uint8Array | undefined> {
    return await this.read(partName(index))
  }
}
