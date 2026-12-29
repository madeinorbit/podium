import { checkWireVersion } from '@podium/client-core/live-connection'
import { WIRE_RELOAD_COUNTER_KEY } from '@podium/client-core/ui-state'
import { createLogger } from '@podium/logger'
import { CLIENT_WIRE_VERSION, type ServerVersion, type SkewVerdict } from '@podium/protocol'
import { NEW_VERSION_NOTICE, reportSkew } from '@/app/skew-notice'
import { forceReload } from '@/lib/force-reload'
import { isIterationMode } from '@/lib/iteration-mode'
import { pageBundleVersion } from '@/lib/logging/build-version'
import { clearReloadBudgetNote, noteReloadBudgetSpent } from '@/lib/reload-budget'
import { askServedAssets, type ServedAssetsAnswer, websiteOrigin } from '@/lib/served-assets'
import { workspaceFetch } from '@/lib/workspace-request'

// Keep the historical import path public while sharing the implementation with
// the root stale-build banner without pulling this feature into its eager graph.
export { forceReload }

/**
 * Wire-version handshake for the web client. A cached PWA shell can outlive a server redeploy
 * that bumped the wire protocol; left alone it would speak a stale dialect to the new server.
 * On boot (and reconnect) the client fetches `/version` and, on a mismatch, HARD-reloads —
 * evicting the service worker + all caches so the browser fetches the fresh shell.
 */

/** sessionStorage key holding this tab's reload budget: how many hard-reloads it has forced,
 *  and — since POD-2253 — WHICH served build it forced them against.
 *  DELIBERATELY not in the replica's ui-state collection: this loop guard must work exactly
 *  when everything else is broken (stale shell, poisoned replica, wedged storage collections)
 *  — it runs before the store exists and must never depend on it.
 *  Spelling lives in the ui-state routing table (POD-329). */
const RELOAD_COUNTER_KEY = WIRE_RELOAD_COUNTER_KEY

const log = createLogger('web:version-guard')
/** After this many reloads AGAINST THE SAME SERVED BUILD, stop looping and surface an error. */
const MAX_RELOADS = 2
/** The build whose spent budget was last logged; a refused reconnect re-checks every step. */
let loggedBlockedTarget: string | null = null

/** Result of a version check: matched, a hard-reload was triggered, or the loop guard tripped.
 *  `deferred`: a refused reconnect held a reload back (see `checkRefusedReconnect`). */
export type VersionCheck =
  | 'ok'
  | 'reloaded'
  | 'blocked'
  | 'server-behind'
  | 'iteration'
  | 'deferred'

/** Re-exported so callers of `checkServedAssets` need only this module. */
export type { ServedAssetsAnswer }

/**
 * WHICH SERVED BUILD A RELOAD IS AIMED AT (POD-2253).
 *
 * The schema digest is the precise half and the wire version is the coarse one; together they
 * are everything `/version` tells us about the build on the other end. Absent fields collapse
 * to `?`, so a server that advertises nothing is one stable target rather than a new one on
 * every poll — otherwise silence would look like perpetual change and reset the budget forever.
 */
function serverBuildKey(server: ServerVersion): string {
  return `${server.wireVersion ?? '?'}/${server.wireSchemaDigest ?? '?'}`
}

/** How many hard-reloads this tab has spent, and the build they were spent against. */
interface ReloadBudget {
  spent: number
  target: string | null
}

function readReloadBudget(): ReloadBudget {
  const none: ReloadBudget = { spent: 0, target: null }
  try {
    const raw = globalThis.sessionStorage?.getItem(RELOAD_COUNTER_KEY)
    if (!raw) return none
    // A bare integer is the PRE-POD-2253 spelling. It records attempts against a build we can
    // no longer name, and an unnameable target can never match — so it reads as an unspent
    // budget. That is the intended reading, not a tolerated one: the tabs holding one are
    // exactly the tabs this issue stranded, and the first thing a new bundle owes them is
    // another attempt.
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return none
    const { n, t } = parsed as { n?: unknown; t?: unknown }
    const spent = typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
    return { spent, target: typeof t === 'string' ? t : null }
  } catch {
    return none
  }
}

function writeReloadBudget(budget: ReloadBudget): void {
  try {
    globalThis.sessionStorage?.setItem(
      RELOAD_COUNTER_KEY,
      JSON.stringify({ n: budget.spent, t: budget.target }),
    )
  } catch {
    // sessionStorage may be unavailable (private mode) — the loop guard degrades gracefully
  }
}

function clearReloadCounter(): void {
  try {
    globalThis.sessionStorage?.removeItem(RELOAD_COUNTER_KEY)
  } catch {
    // ignore — nothing to clear if storage is unavailable
  }
}

/**
 * What to say when an iterate page does not match the server it is proxying to.
 *
 * NAME THE RIGHT MISMATCH. The common case on a VPS is `schema-skew` — the
 * installed server was built from an older commit than the branch being
 * iterated on, so the wire VERSIONS agree and only the schema digest differs.
 * A message about wire numbers there reads "wire 2 against this bundle's 2",
 * which is the sentence that sends someone looking for a bug in the numbers.
 */
export function iterationSkewMessage(verdict: SkewVerdict): string {
  const lead = 'ITERATION MODE: this page is the web UI from source'
  const tail =
    'Reloading cannot fix it — the fresh bundle is the same source. Release your server-side ' +
    'changes through a dev release, or keep to UI-only work.'
  if (verdict === 'schema-skew') {
    return `${lead}, and the installed server it talks to was built from a different commit, so
      the two disagree about the wire schema. Some data it sends may not decode. ${tail}`
      .replace(/\s+/g, ' ')
      .trim()
  }
  return `${lead}, and it speaks a ${verdict === 'client-too-new' ? 'newer' : 'older'} wire
    protocol than the installed server it talks to. ${tail}`
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Fetch the server's `/version` and hard-reload when this cached bundle is out of sync with it:
 * either the bundle predates the server's `minSupportedVersion`, or the two `wireVersion`s differ.
 *
 * - Matched → `'ok'`, clears the loop counter.
 * - Mismatch → `forceReload()`, returns `'reloaded'` (the page is now reloading).
 * - Mismatch persisting after `MAX_RELOADS` reloads AT THE SAME SERVED BUILD → `'blocked'`
 *   (logged), no reload, so a broken deploy can't spin the tab in an endless reload loop. A
 *   server that starts serving a different build resets the budget (POD-2253).
 * - Mismatch in ITERATION MODE → `'iteration'`, never a reload: the page is source and the
 *   fresh bundle would be the same source (POD-2513).
 * - Network / parse error → `'ok'` (never block the app on a flaky `/version`).
 */
export async function checkServerVersion(
  httpOrigin: string,
  /** Injected for the test; production reads the build define. */
  iterating: boolean = isIterationMode(),
  /** Set by a refused reconnect. `signal` aborts the `/version` request (an aborted request
   *  reads as unreachable, so `'ok'`); `mayReload` can hold the reload back. */
  refused?: {
    signal: AbortSignal
    mayReload: (verdict: SkewVerdict, target: string) => boolean
  },
): Promise<VersionCheck> {
  const compatibility = await checkWireVersion(async () => {
    const res = await workspaceFetch(`${httpOrigin}/version`, { signal: refused?.signal })
    return await res.json()
  })
  if (!compatibility) return 'ok'
  const { server, verdict } = compatibility

  if (verdict === 'ok') {
    clearReloadCounter()
    // The mismatch resolved, so the explanation about a spent budget would now
    // be describing a problem that no longer exists.
    clearReloadBudgetNote()
    return 'ok'
  }

  /**
   * ITERATION MODE (POD-2513, spec §7): this page is SOURCE, served by
   * `bun run iterate` in front of the installed server. A mismatch here is the
   * expected state of any branch that has touched the protocol, and it is the
   * one mismatch a reload provably cannot fix — the fresh bundle is the same
   * source. Reloading would burn both attempts and then report the SERVED build
   * as stale, which is the wrong diagnosis about the wrong build. Say what is
   * actually true and leave the budget untouched, so a tab that later loads the
   * installed app starts with a full one.
   *
   * The check sits after the `ok` branch on purpose: a matching iterate page is
   * simply fine, and nothing about this mode should suppress that.
   */
  if (iterating) {
    reportSkew({ source: 'boot-digest', severe: false, message: iterationSkewMessage(verdict) })
    return 'iteration'
  }

  /**
   * This client is AHEAD of its server. A reload cannot fix that: the fresh
   * bundle would be just as far ahead. Reloading here would burn both attempts
   * and then tell the user to rebuild, which is the wrong instruction. The thing
   * to move is the server, so say so and leave the reload budget alone.
   */
  if (verdict === 'client-too-new') {
    reportSkew({
      source: 'boot-digest',
      severe: false,
      message:
        `The server is running an older version of Podium than this app ` +
        `(wire ${server.wireVersion} against ${CLIENT_WIRE_VERSION}). Try again after the service updates.`,
    })
    return 'server-behind'
  }

  const pageOrigin = globalThis.location?.origin
  if (
    pageOrigin === 'tauri://localhost' ||
    pageOrigin === 'http://tauri.localhost' ||
    pageOrigin === 'https://tauri.localhost'
  ) {
    reportSkew({
      source: 'boot-digest',
      severe: true,
      message:
        'Update Podium to continue. This desktop app contains a build that is incompatible with the server.',
    })
    return 'blocked'
  }

  const serverWire = server.wireVersion
  const serverMin = server.minSupportedVersion

  /**
   * A RELOAD BUDGET IS SPENT AGAINST ONE SERVED BUILD (POD-2253).
   *
   * The loop this budget exists to stop is a tab reloading over and over at a server that keeps
   * handing back the SAME stale build — two attempts prove the served bytes are the problem and
   * a third would prove nothing. A build the tab has never seen before is the opposite: it is
   * new evidence, and the eviction that failed against the old one has never been tried against
   * this one. So the budget is keyed to the target, and a genuinely different digest earns a
   * full budget rather than inheriting a spent one.
   *
   * That distinction is the whole of this issue. The first update onto the operation design
   * changed the wire digest, which is exactly when the old bundle most needs the guard — and it
   * met a budget already emptied by an earlier, unrelated mismatch, so the tab stayed dead.
   */
  const target = serverBuildKey(server)
  const budget = readReloadBudget()
  const reloads = budget.target === target ? budget.spent : 0
  if (reloads >= MAX_RELOADS) {
    // A refused reconnect lands here on every backoff step: say it once per build.
    if (loggedBlockedTarget !== target) {
      loggedBlockedTarget = target
      log.error('wire-version mismatch persists; not reloading again', {
        reloads,
        target,
        bundleWire: CLIENT_WIRE_VERSION,
        serverWire,
        serverMin,
      })
    }
    // The loop guard has tripped, so reloading is off the table and this bundle
    // is going to run against a server it does not match. SAY SO — that silence
    // is the whole of POD-1610. The wording avoids "reload": two have already
    // happened and neither worked, which means the SERVED build is stale.
    //
    // The banner is the backstop; the EXPLANATION belongs in the update panel,
    // which is the one place that knows what the update is doing (POD-2102,
    // spec §6.2.3). Record the spent budget here — the panel reads it after the
    // reload that this note is about.
    noteReloadBudgetSpent()
    reportSkew({
      source: 'boot-digest',
      severe: false,
      message:
        'Podium’s server and this page are using different app builds. ' +
        'Some information may be missing. Open the update panel to finish updating.',
    })
    return 'blocked'
  }
  if (refused && !refused.mayReload(verdict, target)) return 'deferred'
  writeReloadBudget({ spent: reloads + 1, target })
  try {
    await forceReload()
  } catch (error) {
    // Reload preparation refused (an unsaved file editor, the save budget), so
    // no reload started and none was spent.
    if (budget.spent > 0) writeReloadBudget(budget)
    else clearReloadCounter()
    throw error
  }
  return 'reloaded'
}

/**
 * THE SENTENCE A PAGE IS OWED BEFORE ITS ASSETS RUN OUT (POD-2721).
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS NOT `checkServerVersion`
 * ---------------------------------------------------------------------------
 *
 * That check is about the WIRE. It asks whether this bundle can still read what
 * this server sends, and in the incident this exists for the answer was yes: the
 * wire version and the schema digest were byte-identical across the swap, so it
 * looked, correctly, at a perfectly compatible pair and said nothing. Meanwhile
 * every lazy chunk the page had not yet fetched had been deleted from the
 * server's disk, and the first thing that told the page so was a failed dynamic
 * import that took the interface down.
 *
 * Those are two different disagreements and they need two different checks. This
 * one compares the entry chunk the page was loaded from against the entry chunk
 * the server is serving now — see `classifyAssets` — which is the only pair that
 * answers "are the URLs I am holding still there?".
 *
 * ---------------------------------------------------------------------------
 * WHY IT ONLY TELLS
 * ---------------------------------------------------------------------------
 *
 * It never reloads, and it never touches the wire guard's reload budget.
 *
 * A page in this state is not broken; it is INCOMPLETE. Everything already
 * loaded still works and the socket has reconnected, so taking the tab away
 * would discard a half-written message to solve a problem the person may not
 * meet for an hour. And an automatic action is the one ingredient POD-2608's
 * unclearable reload loop required — a banner cannot loop, because a render is
 * not an attempt.
 *
 * The escalation belongs where the cost changes: once a chunk really does fail,
 * the page is already showing a crash screen with nothing left to lose, and
 * THERE the reload is the primary button (see `AppErrorPage`). Quiet while it
 * costs nothing; one click exactly when it costs something.
 *
 * ---------------------------------------------------------------------------
 * WHY IT ASKS `/version` RATHER THAN THE PAGE'S OWN STAMP
 * ---------------------------------------------------------------------------
 *
 * A page cannot answer this from anything it fetches for itself: `/podium-build.json`
 * returns whatever is on disk NOW, which after a swap is the build that replaced
 * it — the page would be comparing the new build against itself. Only the server
 * can name the bytes it is currently handing out. The page's half of the pair
 * comes from its own `<script>` element, which is the one fact about it that no
 * later swap can move.
 */
export async function checkServedAssets(
  httpOrigin: string,
  /** Injected for the test; production reads the entry script off this document. */
  page: string | undefined = pageBundleVersion(),
): Promise<ServedAssetsAnswer> {
  const { answer, servedBundle, servedVersion } = await askServedAssets(httpOrigin, page)
  /**
   * NOT REACHABLE IS NOT THE SAME AS NOT KNOWN (POD-2762).
   *
   * Both used to answer `unknown`, and folding them together cost the
   * interface: a chunk that failed while the server was mid-restart was
   * indistinguishable from a chunk that failed for a reason nobody could name,
   * so both landed on the crash page. They are opposite situations. A server
   * that ANSWERS and is serving a different build has moved the assets, and the
   * page should be offered a reload. A server that answers NOTHING has not
   * moved anything — it is coming back, usually within seconds, and the page
   * should wait for it.
   *
   * An unreachable server still says NOTHING here: `reportSkew` is for a build
   * disagreement, and a socket that is briefly down is not one. All that
   * changed is that the caller can now tell the two apart.
   */
  if (answer !== 'replaced') return answer

  log.warn('served web bundle has been replaced under this page', {
    page,
    served: servedBundle,
    servedVersion,
  })
  // Another host than the server serves this page: Podium Cloud.
  if (websiteOrigin(httpOrigin) !== httpOrigin) {
    reportSkew(NEW_VERSION_NOTICE)
    return 'replaced'
  }
  reportSkew({
    source: 'assets-replaced',
    // Not severe: what has already loaded still works. The wording carries the
    // whole of the warning, and overstating it here would outrank a genuine
    // "nothing decodes" notice that deserves the louder banner.
    severe: false,
    message: ASSETS_REPLACED_SENTENCE,
  })
  return 'replaced'
}

/**
 * Direction-neutral on purpose. The incident produced a crash in each direction
 * — a page from the old build after the update landed, and a page from the new
 * build after the coordinator rolled back onto the old one 88 seconds later —
 * so "updated" would be the wrong word half the time. What is always true is
 * that the two are no longer the same app.
 */
export const ASSETS_REPLACED_SENTENCE =
  'Podium’s server is now serving a different app build than this page is running. ' +
  'Anything this page has not already loaded will fail. Reload to pick up the build ' +
  'the server is serving.'

/**
 * THE TAB THAT CANNOT PRESS ITS OWN BUTTON (POD-2253).
 *
 * `checkServerVersion` runs at boot, which covers the tab that is opened after an update. It
 * does nothing for the tab that was ALREADY open when the server swapped build underneath it —
 * and that tab is the bad case, because the first thing a wire-schema change breaks is the
 * app's ability to decode anything, which is to say its ability to be clicked. Today all it
 * gets is a banner telling it to reload: a sentence addressed to a surface that no longer works.
 *
 * The transport's refused frames are proof, not suspicion — this bundle could not read what
 * this server sent. So re-run the handshake, and if `/version` agrees the build genuinely
 * changed, force the takeover rather than asking. When the digests MATCH, the skew is something
 * other than a stale shell (a broken build, a bad frame) and a reload would be a guess, so this
 * stays out of the way and leaves the banner to say so.
 *
 * `refusedFrames === 0` is deliberately not enough. A quarantined row means one item did not
 * decode; whole refused frames mean the bundle is the wrong one. Only the second justifies
 * taking a running tab away from its user.
 *
 * Once per page load: the transport reports skew per frame, and the reload is already in flight
 * by the second one.
 */
let recoveryAttempted = false

export async function recoverFromWireSkew(
  httpOrigin: string,
  skew: { refusedFrames: number },
): Promise<VersionCheck | 'ignored'> {
  if (skew.refusedFrames <= 0 || recoveryAttempted) return 'ignored'
  recoveryAttempted = true
  return await checkServerVersion(httpOrigin)
}

/**
 * THE TAB WHOSE RECONNECTS ARE REFUSED (POD-6940).
 *
 * A server that moved to a newer wire refuses this bundle's WebSocket upgrade
 * (HTTP 426), and a browser socket cannot see that status: the hub only sees a
 * failed dial and retries forever, and none of the checks above runs, because
 * each needs a connection that worked. So a refused reconnect re-runs the boot
 * handshake over `/version`. An unreachable `/version` (the server is still
 * restarting) and a matching one (an ordinary restart) change nothing. A
 * mismatch takes the boot path: the budgeted hard reload in a browser, the
 * "Update Podium" notice in the desktop app.
 *
 * A wire mismatch reloads on the first refused dial: the server refuses every
 * dial from this bundle. A schema-only mismatch (same wire, different digest)
 * reloads only when two consecutive refused dials both see the same served
 * build. The server does not refuse a schema-only bundle, so one failed dial
 * (in flight across the restart, a 503 or 401 upgrade answer) is no reason to
 * take the tab away; the next dial usually succeeds. Any other outcome in
 * between (a match, an unreachable `/version`, another build, a welcome) starts
 * the count again. `dial` is the refused-dial count since the last welcome.
 *
 * One check at a time, and none once a reload is under way: the page is going
 * away, and a second check would spend a second attempt of the reload budget
 * on the same navigation. The `/version` request is bounded below the 10 s
 * backoff cap, so a black-holed request cannot hold the latch. A reload that
 * reload preparation refuses (unsaved file edits) is logged and spends nothing;
 * a later refused dial asks again.
 */
let refusedCheckBusy = false
const REFUSED_CHECK_TIMEOUT_MS = 8_000
/** The served build whose schema-only mismatch the previous refused dial held back. */
let heldSchemaSkew: string | null = null

export async function checkRefusedReconnect(
  httpOrigin: string,
  dial = 1,
): Promise<VersionCheck | 'ignored'> {
  if (dial === 1) heldSchemaSkew = null
  if (refusedCheckBusy) return 'ignored'
  refusedCheckBusy = true
  let result: VersionCheck | undefined
  let held: string | null = null
  try {
    result = await checkServerVersion(httpOrigin, isIterationMode(), {
      signal: AbortSignal.timeout(REFUSED_CHECK_TIMEOUT_MS),
      mayReload: (verdict, target) => {
        if (verdict !== 'schema-skew' || target === heldSchemaSkew) return true
        held = target
        return false
      },
    })
    return result
  } catch (error) {
    log.warn('reload after a refused reconnect did not start', {
      error: error instanceof Error ? error.message : String(error),
    })
    return 'ignored'
  } finally {
    heldSchemaSkew = held
    if (result !== 'reloaded') refusedCheckBusy = false
  }
}

/** Test-only: the once-per-page latches outlive a test file's cases. */
export function resetWireSkewRecovery(): void {
  recoveryAttempted = false
  refusedCheckBusy = false
  heldSchemaSkew = null
  loggedBlockedTarget = null
}
