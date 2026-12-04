import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const readSource = (name: string) => {
  const text = readFileSync(fileURLToPath(new URL(name, import.meta.url)), 'utf8')
  return { text, executable: text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '') }
}
// The request socket and, since POD-7768, the feed socket: the two transports.
const hub = readSource('./socket-hub.ts')
const feedSocket = readSource('./feed-socket.ts')

describe('transport ownership boundary', () => {
  it.each([
    ['socket-hub.ts', hub],
    ['feed-socket.ts', feedSocket],
  ])('%s contains no feed position, healing, WATERMARK, RESCOPE, or EVICT semantics', (_name, {
    text: source,
    executable,
  }) => {
    for (const forbidden of [
      'fetchChangesSince',
      'initialCursor',
      'onMetadataApplied',
      'MetadataAppliedState',
      'metadataCursor',
      'feedCursor',
      'feedEpoch',
      'feedStamp',
      'fromExclusive',
      'parseChangesSinceResult',
      'noteFeedStamp',
      'healMetadata',
      'pendingDeltas',
      'advanceWatermark',
      'watermarkCursor',
      'applyRescope',
      'rescopeCursor',
      'applyEvict',
      'deleteEvicted',
    ]) {
      expect(executable, forbidden).not.toContain(forbidden)
    }
    expect(executable).not.toMatch(/\bwatermark\b/i)
    expect(executable).not.toMatch(/\bevict\b/i)
    expect(source).not.toMatch(/from ['"]\.\.\/replica(?:\/|['"])/)
  })

  /**
   * POD-2061 put a FEED POSITION in `hello`, and the field above is still on the
   * forbidden list — which is the point rather than an oversight. The sink names
   * and fills the field (`feed-hello.ts`); this class spreads what it is handed
   * without reading it, so the two properties hold together: the wire carries a
   * cursor, and the transport still cannot tell you what one is.
   *
   * Asserted as a SPREAD of an opaque local, because that is the only shape with
   * that property. `...(x ?? {})` cannot look inside `x`; `feedCursor: x.seq`
   * would fail the check above, but so would every honest way of writing it, and
   * a check that only fires on the honest spellings is not a check.
   */
  it('the feed socket spreads the sink hello fields without reading them', () => {
    const { executable } = feedSocket
    expect(executable).toMatch(/const helloFields = this\.opts\.sink\.helloFields\(\)/)
    expect(executable).toMatch(/\.\.\.\(helloFields \?\? \{\}\)/)
    // What the sink is told it bought is a boolean derived from PRESENCE alone.
    expect(executable).toMatch(
      /this\.opts\.sink\.connected\(!this\.opts\.sink\.syncHttp && helloFields === null\)/,
    )
  })

  it('the feed socket forwards the four feed frames opaquely to the Replica port', () => {
    expect(feedSocket.executable).toMatch(
      /case 'feedDelta':\s*case 'feedRescope':\s*case 'feedResyncRequired':\s*case 'feedResume':\s*this\.opts\.sink\.frame\(msg\)/,
    )
  })

  it('the request socket holds no sink and sends no feed position (POD-7768)', () => {
    expect(hub.executable).not.toMatch(/helloFields|FeedSinkPort|\.frame\(msg\)/)
    // No dispatch arm for saved data: the table's type excludes the four.
    expect(hub.executable).not.toMatch(/feedDelta:|feedRescope:|feedResyncRequired:|feedResume:/)
    expect(hub.executable).toMatch(/if \(isSavedDataFrame\(msg\)\) return/)
  })

  it('has no terminal-client protocol implementation residue', () => {
    const terminalSource = fileURLToPath(new URL('../../../terminal-client/src/', import.meta.url))
    expect(existsSync(`${terminalSource}connection.ts`)).toBe(false)
    expect(existsSync(`${terminalSource}echo-latency.ts`)).toBe(false)
    const terminalPackage = readFileSync(
      fileURLToPath(new URL('../../../terminal-client/package.json', import.meta.url)),
      'utf8',
    )
    expect(terminalPackage).not.toContain('"./connection"')
  })
})
