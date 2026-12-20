/**
 * UPDATE DELIVERY: turn a resolved artifact reference into verified bytes.
 *
 * Authority (what to run) and delivery (how the artifact arrives) are separate
 * axes. The convergence planner has already selected the platform asset, so
 * this module never re-derives the running platform.
 *
 * ONE PATH FOR EVERY CHANNEL (spec §1). Dev, edge and stable all arrive as a
 * signed feed artifact; what differs between them is only WHICH KEY the
 * signature must be under, and that is a fact about the channel the target came
 * from — see {@link DeliveryDeps.trust}.
 */
import { createHash, verify as cryptoVerify } from 'node:crypto'
import type { FileHandle } from 'node:fs/promises'
import { mkdtemp, open, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  UPDATE_ARTIFACT_INTEGRITY_REFUSAL,
  UPDATE_ARTIFACT_REFUSAL_HEADER,
  type UpdateArtifact,
  type UpdateTrustRoot,
} from '@podium/protocol'
import { fetchFromReleaseOrigin, releaseOriginForArtifact } from './release-origins'
import {
  acceptsUpdateKeyRotation,
  type UpdateKeyRotation,
  updateKeyFingerprint,
} from './update-key-trust'

/** The baked Podium release key: the `release` trust root. */
export const PODIUM_UPDATE_PUBKEY = 'MCowBQYDK2VwAyEAG12/153QJI/SePyYeJQhBSbh1ZsFgkoMkwb823NiYOU='

type PlatformAsset = Extract<UpdateArtifact, { delivery: 'feed' }>['platforms'][string]

export interface DeliveryDeps {
  fetch: typeof fetch
  /** The baked release key — the `release` trust root. */
  pubkey: string
  /**
   * The Ed25519 key this daemon pinned when it paired with its server — the
   * `instance` trust root. Required whenever {@link trust} is `instance`.
   */
  pinnedPubkey?: string
  /** Key the publisher says signed this artifact; never trusted on its word alone. */
  publisherPubkey?: string
  /**
   * The grant's old-key-signed path to {@link publisherPubkey} (POD-9045). A machine that moved
   * to another server may take that server's first grant before the process holding its pin has
   * adopted the server's key at a hello; the same chain proves the key here: trusted only when it
   * leads, signature by signature, from {@link pinnedPubkey} to {@link publisherPubkey}.
   */
  updateKeyRotations?: readonly UpdateKeyRotation[]
  /**
   * WHICH KEY THIS TARGET'S SIGNATURE MUST BE UNDER.
   *
   * It used to be read off the DELIVERY KIND (`bundle` meant the pinned key,
   * anything else the baked one), which conflated "how the bytes travel" with
   * "who is allowed to have signed them" — and left no way at all to express a
   * dev artifact arriving as an ordinary feed download, which is what the dev
   * channel now is. The resolver stamps it on the target from the channel; this
   * is that stamp, carried down to the one place a key is chosen.
   *
   * Absent means `release`, the narrower reading: an instance-signed artifact
   * checked against the baked key simply fails.
   */
  trust?: UpdateTrustRoot
  /**
   * Digest checking is a separate integrity gate from the signature. Tests may
   * disable it when they use a deliberately symbolic digest fixture; production
   * callers leave it enabled (the default).
   */
  verifyDigest?: boolean
  /**
   * Hard deadline for the artifact download. Without one a stalled connection
   * left the daemon in `downloading` forever and the operator watching a row
   * that could never fail.
   */
  downloadTimeoutMs?: number
  /**
   * How long the download may go without receiving a single byte before it is
   * failed as stalled. Defaults to {@link DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS}.
   */
  downloadStallTimeoutMs?: number
  /** Raised when a newer grant supersedes the one being delivered. */
  signal?: AbortSignal
  /**
   * Where delivery says how far it has got (POD-2101, spec §3.3). Called only
   * when {@link decideProgressReport} says the news is worth a frame, so the
   * caller can forward every call straight onto the wire.
   */
  onProgress?: (progress: DeliveryProgress) => void
  /** Injectable clock, so the report cadence is testable without waiting. */
  now?: () => number
}

/**
 * One progress report from a delivery in flight.
 *
 * `percent` is ABSENT rather than zero when the length is unknown: a server
 * with no `content-length` gives us bytes and nothing to divide them by, and a
 * fabricated denominator would be a progress bar that cannot say whether it is
 * moving — the thing this work exists to end.
 */
export interface DeliveryProgress {
  /** Short machine string: `downloading`, `git-fetch`, `git-checkout`, … */
  phase: string
  receivedBytes?: number
  totalBytes?: number
  /** Whole percent, 0–100, only when the total is known. */
  percent?: number
}

/** Long enough for a slow link, short enough that a hung socket still fails. */
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 5 * 60_000

/**
 * A DOWNLOAD THAT RECEIVES NOTHING FOR A MINUTE HAS STALLED (POD-6240).
 *
 * The total deadline above is the wrong bound for a hung transfer: it let a
 * machine sit in `downloading` for five minutes after its last byte, and the
 * coordinator's silence budget had to outwait it. A healthy transfer delivers
 * bytes continuously, so a short no-data bound fails the dead case quickly and
 * with the machine's own reason. It stays below the server's HTTP idle limit
 * (`HTTP_IDLE_TIMEOUT_S`), so the daemon names the stall before the server cuts
 * the connection.
 */
export const DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS = 60_000

/** At most one report every two seconds… */
export const PROGRESS_REPORT_INTERVAL_MS = 2_000
/** …unless the download has moved five percentage points since the last one. */
export const PROGRESS_REPORT_PERCENT_STEP = 5

/**
 * Should this byte of news become a frame?
 *
 * Pure, and deliberately so: the cadence of a heartbeat is a rule, not a timer.
 * Every chunk that arrives asks this question, and the answer has to be cheap,
 * total, and testable in a table rather than by waiting two seconds.
 *
 * "Every 2 s OR every 5 percentage points, whichever comes first" — the time
 * bound keeps a slow link visibly alive, and the percentage bound keeps a fast
 * one from finishing between two ticks with nothing ever reported.
 */
export function decideProgressReport(
  lastSentAt: number | undefined,
  lastPercent: number | undefined,
  now: number,
  percent: number | undefined,
): boolean {
  // Nothing has been said yet: the fact that bytes are arriving is itself news.
  if (lastSentAt === undefined) return true
  if (now - lastSentAt >= PROGRESS_REPORT_INTERVAL_MS) return true
  if (percent === undefined) return false
  if (lastPercent === undefined) return true
  return percent - lastPercent >= PROGRESS_REPORT_PERCENT_STEP
}

function errorChainText(error: unknown): string {
  const messages: string[] = []
  const seen = new Set<unknown>()
  let current = error
  while (current && !seen.has(current) && messages.length < 6) {
    seen.add(current)
    if (current instanceof Error) {
      messages.push(current.message)
      const code = (current as Error & { code?: unknown }).code
      if (typeof code === 'string' && !current.message.includes(code)) messages.push(code)
      current = current.cause
    } else if (typeof current === 'object') {
      const value = current as { code?: unknown; message?: unknown; cause?: unknown }
      if (typeof value.code === 'string') messages.push(value.code)
      if (typeof value.message === 'string') messages.push(value.message)
      current = value.cause
    } else {
      messages.push(String(current))
      break
    }
  }
  return messages.join(' — ')
}

/** DNS absence and refused routes are properties of this published address, not a partial body. */
export function isArtifactAddressUnreachable(error: unknown): boolean {
  return /\b(?:ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)\b|unable to connect|access the url/i.test(
    errorChainText(error),
  )
}

function publicArtifactAddress(raw: string): string {
  try {
    const url = new URL(raw)
    // Signed query parameters are credentials, not useful operator context.
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString()
  } catch {
    return raw.split(/[?#]/u, 1)[0] ?? raw
  }
}

/**
 * THE signature check, for every path that takes bytes off a wire: this
 * module's own delivery and `podium update`'s self-update, which imports it
 * (POD-2106). It used to be two byte-identical copies, and a security
 * primitive with two homes is one that can be fixed in one of them.
 *
 * Returns true iff `signatureB64` is a valid Ed25519 signature over `bytes`
 * under the base64 SPKI/DER public key `pubkeyB64`. A missing or empty
 * signature, a malformed key, or any crypto error returns false and never
 * throws, so every caller fails CLOSED without needing a try block of its own.
 */
export function verifyTarball(
  bytes: Uint8Array,
  signatureB64: string,
  pubkeyB64: string = PODIUM_UPDATE_PUBKEY,
): boolean {
  if (!signatureB64) return false
  try {
    const key = {
      key: Buffer.from(pubkeyB64, 'base64'),
      format: 'der' as const,
      type: 'spki' as const,
    }
    return cryptoVerify(null, bytes, key, Buffer.from(signatureB64, 'base64'))
  } catch {
    return false
  }
}

/** The declared length, or undefined when the server did not declare a usable one. */
function declaredLength(res: {
  headers?: { get(name: string): string | null }
}): number | undefined {
  // Fetch exposes decoded bytes but retains the encoded wire length. Neither
  // progress nor a truncation check can compare those two representations.
  const encoding = res.headers?.get('content-encoding')?.trim().toLowerCase()
  if (encoding && encoding !== 'identity') return undefined
  const raw = res.headers?.get('content-length')
  if (raw === null || raw === undefined) return undefined
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

function assertArtifactLength(expected: number | undefined, received: number): void {
  if (expected !== undefined && expected !== received) {
    throw new Error(`artifact download failed: expected ${expected} bytes, received ${received}`)
  }
}

// Bound eager allocation from an untrusted Content-Length. Larger or decoded
// responses use private scratch storage until their complete length is known.
const MAX_BUFFERED_ARTIFACT_BYTES = 128 * 1024 * 1024

/**
 * Read the artifact, saying how far it has got while it does.
 *
 * A NINE-MINUTE DOWNLOAD USED TO BE ONE FRAME AND THEN SILENCE (spec §1.3):
 * `arrayBuffer()` hands back the whole body at the end, so the only two facts
 * the fleet ever had were "started" and "finished". Streaming the body is what
 * makes the middle observable.
 *
 * The body is streamed even with no reporter attached (the CLI's self-update):
 * every chunk is what proves the transfer is alive, and `onBytes` is how the
 * stall deadline hears it (POD-6240). Only a response without a body stream
 * falls back to the one-shot read.
 */
async function readArtifact(
  res: Response,
  deps: DeliveryDeps,
  onBytes: () => void,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const body = res.body
  const totalBytes = declaredLength(res)
  if (!body) {
    const bytes = new Uint8Array(await res.arrayBuffer())
    assertArtifactLength(totalBytes, bytes.byteLength)
    return bytes
  }

  const onProgress = deps.onProgress
  const now = deps.now ?? Date.now
  const reader = body.getReader()
  let bytes: Uint8Array | undefined
  let scratchDir: string | undefined
  let scratchFile: FileHandle | undefined
  let receivedBytes = 0
  let lastSentAt: number | undefined
  let lastPercent: number | undefined

  try {
    for (;;) {
      const { done, value } = await reader.read().catch((error: unknown) => {
        const total = totalBytes === undefined ? '' : ` of ${totalBytes}`
        throw new Error(
          `artifact download failed after ${receivedBytes}${total} bytes: ${errorChainText(error)}`,
          { cause: error },
        )
      })
      signal.throwIfAborted()
      if (done) break
      if (!value) continue
      receivedBytes += value.byteLength
      if (totalBytes !== undefined && receivedBytes > totalBytes) {
        assertArtifactLength(totalBytes, receivedBytes)
      }
      onBytes()
      if (totalBytes !== undefined && totalBytes <= MAX_BUFFERED_ARTIFACT_BYTES) {
        bytes ??= new Uint8Array(totalBytes)
        bytes.set(value, receivedBytes - value.byteLength)
      } else {
        if (!scratchFile) {
          scratchDir = await mkdtemp(join(tmpdir(), 'podium-update-'))
          scratchFile = await open(join(scratchDir, 'artifact'), 'wx', 0o600)
        }
        await scratchFile.writeFile(value)
      }
      signal.throwIfAborted()
      if (!onProgress) continue
      const percent =
        totalBytes === undefined ? undefined : Math.floor((receivedBytes / totalBytes) * 100)
      const at = now()
      if (!decideProgressReport(lastSentAt, lastPercent, at, percent)) continue
      lastSentAt = at
      lastPercent = percent
      onProgress({
        phase: 'downloading',
        receivedBytes,
        ...(totalBytes !== undefined ? { totalBytes } : {}),
        ...(percent !== undefined ? { percent } : {}),
      })
    }
    // A clean EOF can still be short. Name the transfer failure before the
    // digest gate would misreport the missing bytes as a different artifact.
    assertArtifactLength(totalBytes, receivedBytes)
    if (scratchFile && scratchDir) {
      await scratchFile.close()
      scratchFile = undefined
      // readFile knows the completed size. Return a view of its buffer rather
      // than copying it into another complete array for verification.
      const stored = await readFile(join(scratchDir, 'artifact'), { signal })
      return new Uint8Array(stored.buffer, stored.byteOffset, stored.byteLength)
    }
    return bytes ?? new Uint8Array(0)
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
    try {
      await scratchFile?.close()
    } finally {
      if (scratchDir) await rm(scratchDir, { recursive: true, force: true })
    }
  }
}

/**
 * The `instance` trust root: the pinned key, or the publisher's key when the grant's rotation
 * chain proves it from the pin (the hello's rule, `acceptsUpdateKeyRotation`).
 */
function instanceKey(deps: DeliveryDeps): string | undefined {
  const { pinnedPubkey: pinned, publisherPubkey: publisher } = deps
  if (pinned === undefined || publisher === undefined || publisher === pinned) return pinned
  return acceptsUpdateKeyRotation(pinned, publisher, deps.updateKeyRotations ?? [])
    ? publisher
    : pinned
}

export async function fetchArtifact(
  asset: PlatformAsset,
  deps: DeliveryDeps,
): Promise<{ bytes: Uint8Array }> {
  if (!asset.url) throw new Error('feed delivery requires an artifact URL')

  // WHICH KEY, DECIDED BEFORE THE DOWNLOAD RATHER THAN AFTER IT.
  //
  // The verification itself has to happen at the end — it is over the bytes —
  // but the question "do I even HAVE the key this target names?" is answerable
  // now, and a quarter-gigabyte download that was always going to end in
  // "requires the server update key pinned at pairing" is minutes of a fleet
  // machine's time spent proving something knowable in a nanosecond.
  const trustedPubkey = deps.trust === 'instance' ? instanceKey(deps) : deps.pubkey
  if (trustedPubkey === undefined) {
    throw new Error('this target requires the server update key pinned at pairing')
  }

  const timeoutMs = deps.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS
  const abort = new AbortController()
  // Either bound ends the download: the deadline, or a superseding grant.
  const onCallerAbort = (): void => abort.abort()
  deps.signal?.addEventListener('abort', onCallerAbort, { once: true })
  if (deps.signal?.aborted) abort.abort()
  const timer = setTimeout(() => abort.abort(), timeoutMs)
  ;(timer as { unref?: () => void }).unref?.()
  // The no-data deadline: armed before the request (a server that never
  // answers is stalled too) and re-armed by every chunk that arrives.
  const stallMs = deps.downloadStallTimeoutMs ?? DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS
  let stalled = false
  let stallTimer: ReturnType<typeof setTimeout> | undefined
  const armStall = (): void => {
    if (stallTimer !== undefined) clearTimeout(stallTimer)
    stallTimer = setTimeout(() => {
      stalled = true
      abort.abort()
    }, stallMs)
    ;(stallTimer as { unref?: () => void }).unref?.()
  }
  armStall()
  let bytes: Uint8Array
  let expectedBytes: number | undefined
  try {
    const origin = releaseOriginForArtifact(asset.url)
    const res = origin
      ? await fetchFromReleaseOrigin(asset.url, origin, { signal: abort.signal }, deps.fetch)
      : await deps.fetch(asset.url, { signal: abort.signal })
    if (!res.ok) {
      const refusal = res.headers?.get(UPDATE_ARTIFACT_REFUSAL_HEADER)
      if (res.status === 404 && refusal === UPDATE_ARTIFACT_INTEGRITY_REFUSAL) {
        throw new Error(
          'published artifact digest verification FAILED — refusing to install because the ' +
            'stored bytes changed after publication',
        )
      }
      if (res.status === 404) {
        throw new Error('artifact download returned 404 — not published yet; retry later')
      }
      throw new Error(`artifact download returned ${res.status}`)
    }
    expectedBytes = declaredLength(res)
    bytes = await readArtifact(res, deps, armStall, abort.signal)
    abort.signal.throwIfAborted()
  } catch (error) {
    if (deps.signal?.aborted) throw new Error('artifact download was superseded by a newer grant')
    if (stalled) {
      throw new Error(
        `artifact download stalled: no data received for ${Math.round(stallMs / 1000)}s`,
      )
    }
    if (abort.signal.aborted) {
      throw new Error(`artifact download timed out after ${Math.round(timeoutMs / 1000)}s`)
    }
    if (isArtifactAddressUnreachable(error)) {
      throw new Error(
        `artifact address unreachable: ${publicArtifactAddress(asset.url)} — ${errorChainText(error)}`,
      )
    }
    throw error
  } finally {
    clearTimeout(timer)
    if (stallTimer !== undefined) clearTimeout(stallTimer)
    deps.signal?.removeEventListener('abort', onCallerAbort)
  }

  if (deps.verifyDigest !== false) {
    const actualDigest = `sha256-${createHash('sha256').update(bytes).digest('base64')}`
    if (actualDigest !== asset.digest) {
      throw new Error(
        'digest verification FAILED — refusing to install the artifact ' +
          `(bytes: expected ${expectedBytes ?? 'unknown'}, received ${bytes.byteLength}; ` +
          `digest: expected ${asset.digest}, received ${actualDigest})`,
      )
    }
  }

  // SECURITY GATE, before anything is installed. Download scratch files are
  // private, never executed, and removed before verification. Fail closed on
  // every channel;
  // transport authentication is not a substitute. The dev feed is fetched with
  // machine credentials AND signature-verified, because being allowed to ask
  // for bytes says nothing about who made them.
  if (!verifyTarball(bytes, asset.signature, trustedPubkey)) {
    if (
      deps.publisherPubkey !== undefined &&
      deps.publisherPubkey !== trustedPubkey &&
      verifyTarball(bytes, asset.signature, deps.publisherPubkey)
    ) {
      throw new Error(
        'signature verification FAILED — refusing to install. The package is validly signed, ' +
          'but the publisher update key was replaced after this machine enrolled. The existing ' +
          'pin was kept. After verifying ' +
          updateKeyFingerprint(deps.publisherPubkey) +
          ' out of band with the publisher, recover on this machine with: podium update-key trust ' +
          deps.publisherPubkey,
      )
    }
    throw new Error(
      'signature verification FAILED — refusing to install. The artifact was not ' +
        'signed by the trusted key (tampered, corrupt, or wrong feed). No changes were made.',
    )
  }
  return { bytes }
}
