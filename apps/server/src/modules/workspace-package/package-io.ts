/**
 * WHERE A WORKSPACE PACKAGE LIVES (POD-9039): its manifest and its numbered parts, written once
 * each and read in any order. The transfer between hosts is a later task's; this module has an
 * in-memory package (tests) and a folder of files (`directory.ts`, the development CLI).
 */

/** Writes a package: every part, then the manifest last. */
export interface PackageWriter {
  writePart(index: number, bytes: Uint8Array): Promise<void>
  writeManifest(bytes: Uint8Array): Promise<void>
}

/** Reads a package. A missing manifest or part is `undefined`, never a throw. */
export interface PackageReader {
  readManifest(): Promise<Uint8Array | undefined>
  readPart(index: number): Promise<Uint8Array | undefined>
  /**
   * Whether part `index` is there, without reading it; the importer's `sizes` check asks this
   * when the reader has it (an object-storage spool answers with a HEAD), else reads the part.
   */
  hasPart?(index: number): Promise<boolean>
}

/** A package held in memory, readable and writable (tests). */
export class MemoryPackage implements PackageWriter, PackageReader {
  readonly parts = new Map<number, Uint8Array>()
  manifest: Uint8Array | undefined

  async writePart(index: number, bytes: Uint8Array): Promise<void> {
    this.parts.set(index, new Uint8Array(bytes))
  }

  async writeManifest(bytes: Uint8Array): Promise<void> {
    this.manifest = new Uint8Array(bytes)
  }

  async readManifest(): Promise<Uint8Array | undefined> {
    return this.manifest
  }

  async readPart(index: number): Promise<Uint8Array | undefined> {
    return this.parts.get(index)
  }
}

/** The file name of part `index` in a package folder: `parts/000042`. */
export const partName = (index: number): string => `parts/${String(index).padStart(6, '0')}`
export const MANIFEST_NAME = 'manifest.json'
