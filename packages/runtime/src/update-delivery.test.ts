import { createHash, sign as cryptoSign, generateKeyPairSync } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { UPDATE_ARTIFACT_INTEGRITY_REFUSAL, UPDATE_ARTIFACT_REFUSAL_HEADER } from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type DeliveryProgress,
  decideProgressReport,
  fetchArtifact,
  isArtifactAddressUnreachable,
  PROGRESS_REPORT_INTERVAL_MS,
  PROGRESS_REPORT_PERCENT_STEP,
  verifyTarball,
} from './update-delivery'
import { updateKeyRotationPayload } from './update-key-trust'

const scratchDirs = vi.hoisted(() => [] as string[])

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    mkdtemp: vi.fn(async (prefix: string) => {
      const directory = await actual.mkdtemp(prefix)
      scratchDirs.push(directory)
      return directory
    }),
    open: vi.fn(actual.open),
    readFile: vi.fn(actual.readFile),
  }
})

/**
 * DOWNLOAD PROGRESS (POD-2101, spec §3.3). Two questions, kept apart on
 * purpose: when is there news (a pure rule, tested in a table), and does the
 * stream actually produce it (tested against a real `Response`, no timers).
 */

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const pubkey = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')

const chunk = (byte: number, size: number): Uint8Array => new Uint8Array(size).fill(byte)

function artifactOf(chunks: Uint8Array[]): {
  url: string
  digest: string
  signature: string
  bytes: Uint8Array
} {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0)
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    bytes.set(c, offset)
    offset += c.byteLength
  }
  return {
    url: 'https://x.test/a.tgz',
    digest: `sha256-${createHash('sha256').update(bytes).digest('base64')}`,
    signature: cryptoSign(null, bytes, privateKey).toString('base64'),
    bytes,
  }
}

/** A body that arrives in pieces, like a real one does. */
function streamingFetch(chunks: Uint8Array[], declareLength: boolean): typeof fetch {
  return (async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(c)
        controller.close()
      },
    })
    const total = chunks.reduce((sum, c) => sum + c.byteLength, 0)
    return new Response(stream, {
      status: 200,
      ...(declareLength ? { headers: { 'content-length': String(total) } } : {}),
    })
  }) as unknown as typeof fetch
}

function fetchResponse(response: Response): typeof fetch {
  return (async () => response) as unknown as typeof fetch
}

describe('fetchArtifact buffering', () => {
  function trackScratch() {
    return vi.mocked(fs.mkdtemp).mockClear()
  }

  afterEach(async () => {
    vi.mocked(fs.open).mockReset()
    vi.mocked(fs.readFile).mockReset()
    for (const directory of scratchDirs.splice(0)) {
      await fs.rm(directory, { recursive: true, force: true })
    }
  })

  it.each([true, false])('copies reusable chunks (declared length: %s)', async (declareLength) => {
    const chunks = [chunk(1, 3), chunk(2, 5), chunk(3, 2)]
    const artifact = artifactOf(chunks)
    const scratch = trackScratch()
    const storage = new Uint8Array(16)
    let index = 0
    const response = new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            storage.fill(0)
            const next = chunks[index++]
            if (!next) return controller.close()
            storage.set(next, 2)
            controller.enqueue(storage.subarray(2, 2 + next.byteLength))
          },
        },
        { highWaterMark: 0 },
      ),
      declareLength ? { headers: { 'content-length': String(artifact.bytes.byteLength) } } : {},
    )
    const { bytes } = await fetchArtifact(artifact, { fetch: fetchResponse(response), pubkey })
    expect(bytes).toEqual(artifact.bytes)
    if (declareLength) expect(bytes.buffer.byteLength).toBe(bytes.byteLength)
    expect(response.body?.locked).toBe(false)
    expect(scratch).toHaveBeenCalledTimes(declareLength ? 0 : 1)
    for (const directory of scratchDirs) {
      await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it('does not allocate an enormous declared length and cleans up a short transfer', async () => {
    const artifact = artifactOf([chunk(1, 16)])
    const scratch = trackScratch()
    const response = new Response(artifact.bytes, {
      headers: { 'content-length': String(Number.MAX_SAFE_INTEGER) },
    })
    await expect(
      fetchArtifact(artifact, { fetch: fetchResponse(response), pubkey }),
    ).rejects.toThrow(
      `artifact download failed: expected ${Number.MAX_SAFE_INTEGER} bytes, received 16`,
    )
    expect(scratch).toHaveBeenCalledOnce()
    expect(scratchDirs).toHaveLength(1)
    for (const directory of scratchDirs) {
      await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    expect(response.body?.locked).toBe(false)
  })

  it('cancels the body and removes private scratch storage when opening the file fails', async () => {
    const artifact = artifactOf([chunk(1, 16)])
    trackScratch()
    vi.mocked(fs.open).mockRejectedValueOnce(new Error('scratch storage unavailable'))
    let canceled = false
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(artifact.bytes)
        },
        cancel() {
          canceled = true
        },
      }),
    )
    await expect(
      fetchArtifact(artifact, { fetch: fetchResponse(response), pubkey }),
    ).rejects.toThrow('scratch storage unavailable')
    expect(canceled).toBe(true)
    expect(response.body?.locked).toBe(false)
    expect(scratchDirs).toHaveLength(1)
    for (const directory of scratchDirs) {
      await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it.each([true, false])('cancels after a chunk (declared length: %s)', async (declareLength) => {
    const artifact = artifactOf([chunk(1, 16), chunk(2, 16)])
    trackScratch()
    const caller = new AbortController()
    const abortingFetch = (async (_url: string, init?: RequestInit) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(artifact.bytes.subarray(0, 16))
            init?.signal?.addEventListener('abort', () =>
              controller.error(new DOMException('aborted', 'AbortError')),
            )
          },
        }),
        declareLength ? { headers: { 'content-length': '32' } } : {},
      )) as typeof fetch
    await expect(
      fetchArtifact(artifact, {
        fetch: abortingFetch,
        pubkey,
        signal: caller.signal,
        onProgress: () => caller.abort(),
      }),
    ).rejects.toThrow('artifact download was superseded by a newer grant')
    for (const directory of scratchDirs) {
      await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it.each([true, false])('times out after a chunk (declared length: %s)', async (declareLength) => {
    const artifact = artifactOf([chunk(1, 16), chunk(2, 16)])
    trackScratch()
    const hangingFetch = (async (_url: string, init?: RequestInit) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(artifact.bytes.subarray(0, 16))
            init?.signal?.addEventListener('abort', () =>
              controller.error(new DOMException('aborted', 'AbortError')),
            )
          },
        }),
        declareLength ? { headers: { 'content-length': '32' } } : {},
      )) as typeof fetch
    await expect(
      fetchArtifact(artifact, {
        fetch: hangingFetch,
        pubkey,
        downloadTimeoutMs: 100,
        downloadStallTimeoutMs: 5_000,
      }),
    ).rejects.toThrow(/^artifact download timed out after /)
    for (const directory of scratchDirs) {
      await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it('verifies an empty stream without allocating scratch storage', async () => {
    const artifact = artifactOf([])
    const scratch = trackScratch()
    const { bytes } = await fetchArtifact(artifact, {
      fetch: streamingFetch([], false),
      pubkey,
    })
    expect(bytes.byteLength).toBe(0)
    expect(scratch).not.toHaveBeenCalled()
  })

  it('honors cancellation while reading the completed scratch file', async () => {
    const artifact = artifactOf([chunk(1, 16)])
    const caller = new AbortController()
    trackScratch()
    vi.mocked(fs.readFile).mockImplementationOnce(async () => {
      caller.abort()
      return Buffer.from(artifact.bytes)
    })
    await expect(
      fetchArtifact(artifact, {
        fetch: streamingFetch([artifact.bytes], false),
        pubkey,
        signal: caller.signal,
      }),
    ).rejects.toThrow('artifact download was superseded by a newer grant')
    expect(scratchDirs).toHaveLength(1)
    for (const directory of scratchDirs) {
      await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })
})

describe('decideProgressReport', () => {
  it('speaks the first time bytes arrive, whatever the numbers say', () => {
    expect(decideProgressReport(undefined, undefined, 0, undefined)).toBe(true)
    expect(decideProgressReport(undefined, undefined, 0, 0)).toBe(true)
  })

  it('speaks again once the interval has passed, even with no percentage', () => {
    expect(
      decideProgressReport(1_000, undefined, 1_000 + PROGRESS_REPORT_INTERVAL_MS, undefined),
    ).toBe(true)
    expect(decideProgressReport(1_000, 10, 1_000 + PROGRESS_REPORT_INTERVAL_MS - 1, 10)).toBe(false)
  })

  it('speaks early when the download has moved five points', () => {
    expect(decideProgressReport(1_000, 10, 1_100, 10 + PROGRESS_REPORT_PERCENT_STEP)).toBe(true)
    expect(decideProgressReport(1_000, 10, 1_100, 10 + PROGRESS_REPORT_PERCENT_STEP - 1)).toBe(
      false,
    )
  })

  it('stays quiet inside the interval when the length is unknown', () => {
    // Nothing to compare, so the only thing that can earn a frame is time —
    // otherwise every chunk of a large unmeasurable body would be a message.
    expect(decideProgressReport(1_000, undefined, 1_500, undefined)).toBe(false)
  })

  it('speaks once a percentage becomes knowable at all', () => {
    expect(decideProgressReport(1_000, undefined, 1_100, 3)).toBe(true)
  })
})

describe('fetchArtifact progress', () => {
  it('reports percent as the body arrives, and still verifies the whole thing', async () => {
    const chunks = [chunk(1, 25), chunk(2, 25), chunk(3, 25), chunk(4, 25)]
    const artifact = artifactOf(chunks)
    const seen: DeliveryProgress[] = []
    const { bytes } = await fetchArtifact(artifact, {
      fetch: streamingFetch(chunks, true),
      pubkey,
      onProgress: (progress) => seen.push(progress),
      // Frozen: every report below is earned by the percentage, not by time.
      now: () => 0,
    })

    expect(bytes.byteLength).toBe(100)
    expect(Array.from(bytes)).toEqual(Array.from(artifact.bytes))
    expect(seen.map((p) => p.percent)).toEqual([25, 50, 75, 100])
    expect(seen.every((p) => p.phase === 'downloading')).toBe(true)
    expect(seen.at(-1)).toMatchObject({ receivedBytes: 100, totalBytes: 100 })
  })

  it('reports bytes with NO percent when nothing declared a length', async () => {
    const chunks = [chunk(1, 10), chunk(2, 10), chunk(3, 10)]
    const artifact = artifactOf(chunks)
    const seen: DeliveryProgress[] = []
    let clock = 0
    await fetchArtifact(artifact, {
      fetch: streamingFetch(chunks, false),
      pubkey,
      onProgress: (progress) => seen.push(progress),
      now: () => {
        // One interval per chunk: with no percentage to compare, time is the
        // only thing that can earn a frame, and here every chunk earns one.
        clock += PROGRESS_REPORT_INTERVAL_MS
        return clock
      },
    })

    expect(seen.map((p) => p.percent)).toEqual([undefined, undefined, undefined])
    expect(seen.map((p) => p.totalBytes)).toEqual([undefined, undefined, undefined])
    expect(seen.map((p) => p.receivedBytes)).toEqual([10, 20, 30])
  })

  it('returns the same bytes when nobody is listening for progress', async () => {
    const chunks = [chunk(7, 8)]
    const artifact = artifactOf(chunks)
    const { bytes } = await fetchArtifact(artifact, {
      fetch: streamingFetch(chunks, true),
      pubkey,
    })
    expect(Array.from(bytes)).toEqual(Array.from(artifact.bytes))
  })

  it('still refuses a tampered body it streamed', async () => {
    const chunks = [chunk(1, 16), chunk(2, 16)]
    const artifact = artifactOf(chunks)
    await expect(
      fetchArtifact(
        { ...artifact, digest: 'sha256-wrong' },
        {
          fetch: streamingFetch(chunks, true),
          pubkey,
          onProgress: () => {},
        },
      ),
    ).rejects.toThrow(/digest/i)
  })

  it('distinguishes a short body from a complete artifact with a bad digest', async () => {
    const artifact = artifactOf([chunk(1, 16), chunk(2, 16)])
    const response = new Response(artifact.bytes.subarray(0, 16), {
      headers: { 'content-length': '32' },
    })
    await expect(
      fetchArtifact(artifact, { fetch: fetchResponse(response), pubkey }),
    ).rejects.toThrow('artifact download failed: expected 32 bytes, received 16')
    expect(response.body?.locked).toBe(false)
  })

  it('cancels a body that exceeds its declared length before reading any more', async () => {
    const artifact = artifactOf([chunk(1, 16)])
    let canceled = false
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(artifact.bytes)
        },
        cancel() {
          canceled = true
        },
      }),
      { headers: { 'content-length': '8' } },
    )
    await expect(
      fetchArtifact(artifact, {
        fetch: fetchResponse(response),
        pubkey,
        downloadStallTimeoutMs: 30,
      }),
    ).rejects.toThrow('artifact download failed: expected 8 bytes, received 16')
    expect(canceled).toBe(true)
    expect(response.body?.locked).toBe(false)
  })

  it('includes the received byte count when the transport errors mid-body', async () => {
    const artifact = artifactOf([chunk(1, 16), chunk(2, 16)])
    let reads = 0
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (reads++ === 0) controller.enqueue(artifact.bytes.subarray(0, 16))
          else controller.error(new Error('connection reset'))
        },
      }),
      { headers: { 'content-length': '32' } },
    )
    await expect(
      fetchArtifact(artifact, { fetch: fetchResponse(response), pubkey }),
    ).rejects.toThrow('artifact download failed after 16 of 32 bytes: connection reset')
    expect(response.body?.locked).toBe(false)
  })

  it('does not use the encoded HTTP length as the decoded artifact length', async () => {
    const artifact = artifactOf([chunk(1, 32)])
    const seen: DeliveryProgress[] = []
    // Fetch exposes decoded bytes while preserving the wire headers.
    const response = new Response(artifact.bytes, {
      headers: { 'content-length': '8', 'content-encoding': 'gzip' },
    })
    const { bytes } = await fetchArtifact(artifact, {
      fetch: fetchResponse(response),
      pubkey,
      onProgress: (progress) => seen.push(progress),
    })
    expect(bytes).toEqual(artifact.bytes)
    expect(seen).toEqual([{ phase: 'downloading', receivedBytes: 32 }])
  })

  it('ignores a fractional length instead of using it as a transfer total', async () => {
    const artifact = artifactOf([chunk(1, 16)])
    const seen: DeliveryProgress[] = []
    const response = new Response(artifact.bytes, { headers: { 'content-length': '1.5' } })
    const { bytes } = await fetchArtifact(artifact, {
      fetch: fetchResponse(response),
      pubkey,
      onProgress: (progress) => seen.push(progress),
    })
    expect(bytes).toEqual(artifact.bytes)
    expect(seen).toEqual([{ phase: 'downloading', receivedBytes: 16 }])
  })

  it('records expected and received digests for a complete but different body', async () => {
    const artifact = artifactOf([chunk(1, 32)])
    const other = artifactOf([chunk(2, 32)])
    await expect(
      fetchArtifact(artifact, {
        fetch: streamingFetch([other.bytes], true),
        pubkey,
      }),
    ).rejects.toThrow(
      `digest verification FAILED — refusing to install the artifact ` +
        `(bytes: expected 32, received 32; digest: expected ${artifact.digest}, received ${other.digest})`,
    )
  })

  it('names an address that cannot resolve or accept a connection as permanent', async () => {
    const artifact = artifactOf([chunk(1, 8)])
    await expect(
      fetchArtifact(
        { ...artifact, url: 'https://missing.example/a.tgz?signature=secret' },
        {
          fetch: (async () => {
            throw new TypeError('fetch failed', {
              cause: Object.assign(new Error('connect ECONNREFUSED'), {
                code: 'ECONNREFUSED',
              }),
            })
          }) as typeof fetch,
          pubkey,
        },
      ),
    ).rejects.toThrow(
      'artifact address unreachable: https://missing.example/a.tgz — fetch failed — connect ECONNREFUSED',
    )
  })

  it('fails a download that stops receiving data, naming the stall (POD-6240)', async () => {
    const artifact = artifactOf([chunk(1, 8), chunk(2, 8)])
    // One chunk, then nothing: the shape of a transfer whose link went quiet.
    // Like a real fetch body, it errors when the request's signal aborts.
    const hangingFetch = (async (_url: string, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk(1, 8))
          init?.signal?.addEventListener('abort', () =>
            controller.error(new DOMException('aborted', 'AbortError')),
          )
        },
      })
      return new Response(stream, { status: 200 })
    }) as unknown as typeof fetch
    await expect(
      fetchArtifact(artifact, { fetch: hangingFetch, pubkey, downloadStallTimeoutMs: 40 }),
    ).rejects.toThrow(/^artifact download stalled: no data received for /)
  })

  it('lets a slow transfer that keeps delivering outlive the stall bound', async () => {
    const chunks = [chunk(1, 8), chunk(2, 8), chunk(3, 8), chunk(4, 8), chunk(5, 8)]
    const artifact = artifactOf(chunks)
    // Each chunk arrives inside the bound; the whole transfer takes longer than it.
    const slowFetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (const c of chunks) {
            await new Promise((resolve) => setTimeout(resolve, 30))
            controller.enqueue(c)
          }
          controller.close()
        },
      })
      return new Response(stream, { status: 200 })
    }) as unknown as typeof fetch
    const { bytes } = await fetchArtifact(artifact, {
      fetch: slowFetch,
      pubkey,
      downloadStallTimeoutMs: 100,
    })
    expect(Array.from(bytes)).toEqual(Array.from(artifact.bytes))
  })

  it('keeps truncated and timed-out transfers retryable', () => {
    expect(isArtifactAddressUnreachable(new Error('ECONNRESET after 2 MB'))).toBe(false)
    expect(isArtifactAddressUnreachable(new Error('artifact download timed out after 300s'))).toBe(
      false,
    )
    expect(
      isArtifactAddressUnreachable(
        Object.assign(new Error('fetch failed'), {
          cause: Object.assign(new Error('getaddrinfo ENOTFOUND missing.example'), {
            code: 'ENOTFOUND',
          }),
        }),
      ),
    ).toBe(true)
  })
})

/**
 * WHICH KEY GETS TO SAY YES (spec §1, dispositions 1 and 2).
 *
 * This is the whole security content of turning `dev` into a pulled channel.
 * The selection used to be `delivery === 'bundle' ? pinned : baked`, which asked
 * about the TRANSPORT; now it asks about the CHANNEL, through the `trust` the
 * server's resolver stamped on the target.
 *
 * Every case below signs a REAL body with a REAL key and pushes it through the
 * real download path, because the failure this guards against is precisely a
 * signature check that passes for the wrong reason. Both directions are here:
 * a target may not be verified against a key it did not name, whichever way
 * round the mistake is made.
 */
describe('fetchArtifact trust root', () => {
  const instance = generateKeyPairSync('ed25519')
  const instancePubkey = instance.publicKey
    .export({ type: 'spki', format: 'der' })
    .toString('base64')

  /** The same bytes, signed by the instance key instead of the release key. */
  function instanceSigned(chunks: Uint8Array[]): ReturnType<typeof artifactOf> {
    const artifact = artifactOf(chunks)
    return {
      ...artifact,
      signature: cryptoSign(null, artifact.bytes, instance.privateKey).toString('base64'),
    }
  }

  const body = [chunk(9, 32)]

  it('verifies an instance-trusted target against the PINNED key', async () => {
    const artifact = instanceSigned(body)
    const { bytes } = await fetchArtifact(artifact, {
      fetch: streamingFetch(body, true),
      pubkey,
      pinnedPubkey: instancePubkey,
      trust: 'instance',
    })
    expect(bytes.byteLength).toBe(32)
  })

  it('verifies a release-trusted target against the BAKED key', async () => {
    const artifact = artifactOf(body)
    const { bytes } = await fetchArtifact(artifact, {
      fetch: streamingFetch(body, true),
      pubkey,
      pinnedPubkey: instancePubkey,
      trust: 'release',
    })
    expect(bytes.byteLength).toBe(32)
  })

  it('REFUSES an instance-signed artifact offered on a release-trusted target', async () => {
    // The acceptance case: a release channel's manifest points at a dev-feed
    // artifact. The bytes download and hash fine; only the key says no.
    await expect(
      fetchArtifact(instanceSigned(body), {
        fetch: streamingFetch(body, true),
        pubkey,
        pinnedPubkey: instancePubkey,
        trust: 'release',
      }),
    ).rejects.toThrow(/signature verification FAILED/i)
  })

  it('REFUSES a release-signed artifact offered on an instance-trusted target', async () => {
    await expect(
      fetchArtifact(artifactOf(body), {
        fetch: streamingFetch(body, true),
        pubkey,
        pinnedPubkey: instancePubkey,
        trust: 'instance',
      }),
    ).rejects.toThrow(/signature verification FAILED/i)
  })

  it('treats an ABSENT trust root as `release`, never as "whatever verifies"', async () => {
    await expect(
      fetchArtifact(instanceSigned(body), {
        fetch: streamingFetch(body, true),
        pubkey,
        pinnedPubkey: instancePubkey,
      }),
    ).rejects.toThrow(/signature verification FAILED/i)
  })

  it('fails closed when an instance-trusted target reaches a daemon with no pinned key', async () => {
    await expect(
      fetchArtifact(instanceSigned(body), {
        fetch: streamingFetch(body, true),
        pubkey,
        trust: 'instance',
      }),
    ).rejects.toThrow(/pinned at pairing/i)
  })
})

/**
 * WHAT A REFUSED DOWNLOAD IS ALLOWED TO SAY (POD-2739).
 *
 * A mutated artifact reaches this function in one of two shapes, and only one
 * of them ever gets as far as the bytes:
 *
 *  - EQUAL SIZE. The origin cannot tell, streams it, and the digest and
 *    signature checks below the download name it here.
 *  - SIZE CHANGED. The origin's own cheap guard catches it first and answers a
 *    fail-closed 404 carrying the integrity marker, because a non-enumerating
 *    status is not a reason to lose the verdict.
 *
 * Both must land on a sentence that names digest or signature, because that is
 * what `classifyUpdateFailureDetail` turns into `machine-artifact-rejected`
 * rather than `download-failed`. The third case is the control: an ORDINARY
 * 404 must stay the transport answer it is, or the marker means nothing.
 */
describe('fetchArtifact refusal naming', () => {
  const body = [chunk(9, 32)]

  const notFound = (headers?: Record<string, string>): typeof fetch =>
    (async () =>
      new Response('not found', {
        status: 404,
        ...(headers ? { headers } : {}),
      })) as unknown as typeof fetch

  it('names an integrity-marked 404 as a digest refusal', async () => {
    await expect(
      fetchArtifact(artifactOf(body), {
        fetch: notFound({ [UPDATE_ARTIFACT_REFUSAL_HEADER]: UPDATE_ARTIFACT_INTEGRITY_REFUSAL }),
        pubkey,
      }),
    ).rejects.toThrow(/digest verification FAILED/i)
  })

  it('leaves an ordinary 404 the transport answer it is', async () => {
    await expect(fetchArtifact(artifactOf(body), { fetch: notFound(), pubkey })).rejects.toThrow(
      /artifact download returned 404/i,
    )
  })

  it('names an EQUAL-SIZE byte mutation by digest, over the bytes', async () => {
    // The shape the origin cannot see. Same length, one byte different, and the
    // manifest — digest, signature and all — untouched.
    const artifact = artifactOf(body)
    const mutated = [chunk(9, 31), chunk(8, 1)]
    await expect(
      fetchArtifact(artifact, { fetch: streamingFetch(mutated, true), pubkey }),
    ).rejects.toThrow(/digest verification FAILED/i)
  })

  it('still names it when the digest check is the one that is skipped', async () => {
    // Belt and braces: the signature is over the BYTES, not over the manifest,
    // so a mutation cannot survive by leaving the signature file alone.
    const artifact = artifactOf(body)
    const mutated = [chunk(9, 31), chunk(8, 1)]
    await expect(
      fetchArtifact(artifact, {
        fetch: streamingFetch(mutated, true),
        pubkey,
        verifyDigest: false,
      }),
    ).rejects.toThrow(/signature verification FAILED/i)
  })
})

describe('fetchArtifact signing-key diagnosis', () => {
  const replacement = generateKeyPairSync('ed25519')
  const replacementPubkey = replacement.publicKey
    .export({ type: 'spki', format: 'der' })
    .toString('base64')

  it('names a publisher key replacement only when that key verifies the intact artifact', async () => {
    const bytes = new Uint8Array([4, 5, 6])
    const asset = {
      url: 'https://x.test/rotated.tgz',
      digest: 'sha256-' + createHash('sha256').update(bytes).digest('base64'),
      signature: cryptoSign(null, bytes, replacement.privateKey).toString('base64'),
    }

    await expect(
      fetchArtifact(asset, {
        fetch: (async () => new Response(bytes)) as unknown as typeof fetch,
        pubkey,
        pinnedPubkey: pubkey,
        publisherPubkey: replacementPubkey,
        trust: 'instance',
      }),
    ).rejects.toThrow(/publisher update key was replaced after this machine enrolled/)
  })

  // POD-9045 r1: a machine moved to a hosted server took the hosted grant while the process that
  // judges grants still pinned the source's key. The grant's chain proves the new key from the pin.
  const rotatedAsset = (bytes: Uint8Array) => ({
    url: 'https://x.test/moved.tgz',
    digest: 'sha256-' + createHash('sha256').update(bytes).digest('base64'),
    signature: cryptoSign(null, bytes, replacement.privateKey).toString('base64'),
  })

  it('trusts the publisher key when the grant chain leads to it from the pin', async () => {
    const bytes = new Uint8Array([1, 9, 4, 5])
    const rotation = {
      from: pubkey,
      to: replacementPubkey,
      signature: cryptoSign(
        null,
        updateKeyRotationPayload(pubkey, replacementPubkey),
        privateKey,
      ).toString('base64'),
    }
    const fetched = await fetchArtifact(rotatedAsset(bytes), {
      fetch: (async () => new Response(bytes)) as unknown as typeof fetch,
      pubkey,
      pinnedPubkey: pubkey,
      publisherPubkey: replacementPubkey,
      updateKeyRotations: [rotation],
      trust: 'instance',
    })
    expect([...fetched.bytes]).toEqual([...bytes])
  })

  it('keeps the pin when the grant chain is not signed by the pinned key', async () => {
    const bytes = new Uint8Array([1, 9, 4, 6])
    const forged = {
      from: pubkey,
      to: replacementPubkey,
      signature: cryptoSign(
        null,
        updateKeyRotationPayload(pubkey, replacementPubkey),
        replacement.privateKey,
      ).toString('base64'),
    }
    await expect(
      fetchArtifact(rotatedAsset(bytes), {
        fetch: (async () => new Response(bytes)) as unknown as typeof fetch,
        pubkey,
        pinnedPubkey: pubkey,
        publisherPubkey: replacementPubkey,
        updateKeyRotations: [forged],
        trust: 'instance',
      }),
    ).rejects.toThrow(/publisher update key was replaced after this machine enrolled/)
  })

  it('keeps the existing tamper wording when neither pinned nor advertised key verifies', async () => {
    const signed = new Uint8Array([7, 8, 9])
    const tampered = new Uint8Array([7, 8, 10])
    const asset = {
      url: 'https://x.test/tampered.tgz',
      digest: 'sha256-' + createHash('sha256').update(tampered).digest('base64'),
      signature: cryptoSign(null, signed, privateKey).toString('base64'),
    }

    await expect(
      fetchArtifact(asset, {
        fetch: (async () => new Response(tampered)) as unknown as typeof fetch,
        pubkey,
        pinnedPubkey: pubkey,
        publisherPubkey: replacementPubkey,
        trust: 'instance',
      }),
    ).rejects.toThrow(
      'The artifact was not signed by the trusted key (tampered, corrupt, or wrong feed).',
    )
  })
})

/**
 * THE PURE SECURITY PRIMITIVE, consolidated here by POD-2106. These arms lived
 * in `apps/cli/src/podium-update.test.ts` against the CLI's own byte-identical
 * copy of `verifyTarball`; the copy is gone and the CLI imports this one, so
 * the tests come with it rather than being left guarding a deleted function.
 *
 * The suite above signs real bodies and exercises verification through
 * `fetchArtifact`. This one goes at the function directly, because the cases
 * that matter are the REJECTIONS — and a rejection reached through the whole
 * download path is indistinguishable from a download that simply failed.
 */
describe('verifyTarball', () => {
  // An independent keypair, so payloads can be signed deterministically in the
  // test; the committed dev pubkey default is exercised by the round-trip path.
  const keys = generateKeyPairSync('ed25519')
  const pubB64 = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
  const sigB64 = cryptoSign(null, payload, keys.privateKey).toString('base64')

  it('accepts a correctly-signed payload', () => {
    expect(verifyTarball(payload, sigB64, pubB64)).toBe(true)
  })
  it('REJECTS a tampered payload (same signature)', () => {
    const tampered = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 9])
    expect(verifyTarball(tampered, sigB64, pubB64)).toBe(false)
  })
  it('REJECTS a wrong signature (signed by a different key)', () => {
    const other = generateKeyPairSync('ed25519').privateKey
    const wrongSig = cryptoSign(null, payload, other).toString('base64')
    expect(verifyTarball(payload, wrongSig, pubB64)).toBe(false)
  })
  it('REJECTS a missing/empty signature', () => {
    expect(verifyTarball(payload, '', pubB64)).toBe(false)
  })
  it('REJECTS garbage that is not a valid signature (no throw)', () => {
    expect(verifyTarball(payload, 'not-base64-sig!!', pubB64)).toBe(false)
  })
  it('REJECTS a malformed public key rather than throwing out of the caller', () => {
    expect(verifyTarball(payload, sigB64, 'not-a-key')).toBe(false)
  })
})
