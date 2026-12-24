/**
 * The old address no longer serves any bundle. A signed-in browser or desktop
 * starting here can still rescue composer text from its own origin. Keep this
 * script self-contained and static. No user or server value goes into JS.
 *
 * The keys below are the durable web replica format (web/lib/accounts,
 * web/lib/kernelReplica, sync/adapters/indexeddb/schema). Read only the active
 * principal. Erasure waits for an acknowledgement from the exact Cloud tab or
 * the desktop command, which separately verifies the notice and prompts.
 *
 * The phone website keeps its text under its own names, in the same formats
 * (mobile/client/browser-accounts, replica-storage-constants). Podium Cloud's
 * phone page is cross-origin isolated, so no tab can hand it anything: the text
 * is shown here to copy, and nothing is erased (POD-9208).
 */
export const movedPageScript = String.raw`
(() => {
  const link = document.querySelector('a')
  const status = document.querySelector('p')
  const desktop = window.__PODIUM_DESKTOP__
  const source = location.origin
  const movedTo = document.body.dataset.movedTo
  const workspaceId = document.body.dataset.workspace
  // Without a sign-in here the desktop cannot switch: the link opens the person's browser.
  if (desktop) link.target = '_blank'
  if (!workspaceId || window !== top || !window.isSecureContext) return
  function signedIn(accounts, replica) {
    const profileKey = accounts + encodeURIComponent(JSON.stringify([source, ''])) + '.profiles.v1'
    const saved = localStorage.getItem(profileKey)
    const state = JSON.parse(saved || '{}')
    const profile = state.profiles?.find(row => row.id === state.activeProfileId)
    if (profile?.httpOrigin !== source || profile.signedOut || profile.mode !== 'protected' ||
        !profile.syncBoundaryId || !profile.memberId || !document.body.dataset.signedIn) return
    const memberId = profile.memberId
    const principal = JSON.stringify([profile.syncBoundaryId, memberId])
    return {
      profileKey, saved, memberId, principal,
      prefix: replica + encodeURIComponent(principal) + '.',
      range: IDBKeyRange.bound([principal], [principal, []]),
    }
  }
  const read = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject()
  })
  const nonempty = s => typeof s === 'string' && s.length > 0
  const savedDrafts = prefix => {
    const settings = JSON.parse(localStorage.getItem(prefix + 'uistate.v1') || '{}')
    return Object.values(JSON.parse(settings['podium.drafts.v1'] || '{}')).filter(r => nonempty(r.text))
  }
  async function savedQueue(db, range) {
    const rows = db.objectStoreNames.contains('outbox')
      ? await read(db.transaction('outbox').objectStore('outbox').getAll(range)) : []
    return rows.sort((a,b) => a.ordinal - b.ordinal).map(row => row.record)
      .filter(r => ['queued','sending','accepted'].includes(r.state) &&
        ['sessions.sendText','sessions.resumeAndSend'].includes(r.command.name))
      .map(r => r.input.text).filter(nonempty)
  }
  async function showText({prefix, range}, database) {
    const show = text => {
      const box = document.createElement('textarea')
      box.readOnly = true
      box.value = text
      box.style.cssText = 'display:block;width:100%;box-sizing:border-box;margin:0 0 .75rem;padding:.5rem;font:inherit'
      list.append(box)
    }
    const list = document.createElement('section')
    const intro = document.createElement('p')
    intro.textContent = 'Your drafts and queued messages on this phone. Copy anything you still need. Check the conversation before sending again.'
    list.append(intro)
    const put = texts => { texts.forEach(show); if (texts.length) document.body.append(list) }
    // A draft the old server had confirmed moved with the workspace.
    put(savedDrafts(prefix).filter(r => r.dirty !== false).map(r => r.text))
    const db = await read(indexedDB.open(database))
    try { put(await savedQueue(db, range)) } finally { db.close() }
  }
  const phone = !desktop && signedIn('podium.accounts.mobile-web.', 'podium.replica.principal.')
  if (phone) showText(phone, 'podium-replica.db').catch(() => {})
  const web = signedIn('podium.accounts.web.', 'podium.kernel-replica.principal.')
  if (!web) return
  // A phone that also used the desktop website: Podium Cloud opens its phone page there.
  if (!desktop && /iPhone|iPod|Android.+Mobile/i.test(navigator.userAgent)) {
    showText(web, 'podium-kernel-replica').catch(() => {})
    return
  }
  if (desktop) link.removeAttribute('href')
  const {profileKey, saved, memberId, principal, prefix, range} = web
  const assertCurrent = () => {
    if (localStorage.getItem(profileKey) !== saved) throw new Error()
  }
  async function snapshot(db) {
    return {memberId, workspaceId, drafts: savedDrafts(prefix).map(r => r.text), queued: await savedQueue(db, range)}
  }
  async function erase(db) {
    assertCurrent()
    if (db.objectStoreNames.length) {
      const tx = db.transaction(Array.from(db.objectStoreNames), 'readwrite')
      for (const name of db.objectStoreNames) tx.objectStore(name).delete(range)
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve
        tx.onabort = reject
      })
    }
    for (const key of Object.keys(localStorage)) if (key.startsWith(prefix)) localStorage.removeItem(key)
    localStorage.removeItem(profileKey)
    await read(indexedDB.deleteDatabase('podium-transcripts:' + encodeURIComponent(principal)))
  }
  function browserTransfer(text) {
    const target = new URL(link.href)
    target.searchParams.set('workspaceId', workspaceId)
    target.hash = 'podium-move=' + encodeURIComponent(source)
    const child = window.open(target.href, '_blank')
    if (!child) throw new Error()
    return new Promise((resolve, reject) => {
      let sent = false
      const stop = () => {
        clearTimeout(timer)
        window.removeEventListener('message', answer)
      }
      const timer = setTimeout(() => { stop(); reject() }, 30000)
      function answer(event) {
        if (event.source !== child || event.origin !== target.origin) return
        if (!sent && event.data === 'podium.move-ready') {
          sent = true
          text.then(value => {
            assertCurrent()
            child.postMessage({type:'podium.move-text', text:value}, target.origin)
          }).catch(() => { stop(); reject() })
        } else if (sent && event.data === 'podium.move-received') {
          stop()
          resolve()
        }
      }
      window.addEventListener('message', answer)
    })
  }
  let busy = false
  async function follow(event) {
    event?.preventDefault()
    if (busy) return
    busy = true
    let db
    try {
      assertCurrent()
      const opened = read(indexedDB.open('podium-kernel-replica'))
      const text = opened.then(store => { db = store; return snapshot(db) })
      if (desktop) {
        if (!await desktop.confirmCloudMove({source, movedTo, workspaceId}, await text)) {
          busy = false
          return
        }
      } else {
        await Promise.all([text, browserTransfer(text)])
      }
      await erase(db)
      if (desktop) await desktop.finishCloudMove()
      status.textContent = 'Continue in Podium Cloud. You can close this tab.'
    } catch {
      busy = false
      status.textContent = 'Could not finish the move. Try again.'
    } finally {
      db?.close()
    }
  }
  status.textContent = 'You can copy your drafts and queued messages after signing in. Nothing sends automatically. Attachments stay behind.'
  if (desktop) {
    const button = document.createElement('button')
    button.textContent = 'Switch and sign in'
    button.onclick = follow
    document.body.append(button)
    follow()
  } else link.onclick = follow
})()
`
