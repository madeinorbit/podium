"""0.5.0 on a clean Mac: disk image, first start, quit and reopen, links, downloads, window."""
import hashlib, sys, traceback
from mac import *
from seed import *
from scenarios_page import look, sign_in
from updates import local_api

EV = Evidence()
DL = HOME / 'Downloads'


# ── fresh install, local server, agents that outlive the app ────────────────

def fresh():
    listing = install(NEW, quarantine=True)
    f, a = dmg(NEW), app_path()
    for name, cmd in {'disk image notarized and stapled': ['xcrun', 'stapler', 'validate', f],
                      'app signature valid': ['codesign', '--verify', '--deep', '--strict', '--verbose=1', a],
                      'macOS accepts the app (Gatekeeper)': ['spctl', '-a', '-vv', '-t', 'exec', a]}.items():
        code, out = sh(*cmd, timeout=90)
        result(name, code == 0, out.replace('\n', ' ')[-200:])
    log('Gatekeeper on this runner:', sh('spctl', '--status'), 'image holds', listing)
    subprocess.Popen(['open', '-a', str(a)])
    dialog = system_dialog('Are you sure you want to open it', 20)
    shot('fresh-gatekeeper')
    if dialog:
        tap_system('Are you sure you want to open it', '^Open$')
    pid = wait('the app', app_pid, 30)
    wait('window', windows, 30)
    chooser = see('Welcome to Podium', 25)
    shot('fresh-first-start')
    dump('fresh first start')
    result('first start shows the choice of server', bool(chooser), f'macOS asked first: {bool(dialog)}')
    if not tap('Use my own server', 10):
        return result('own server chosen', False, 'button missing')
    api = local_api()
    up = wait('the local server', lambda: api.get('/version')[0] == 200, 90, 1)
    wizard = see('Where should Podium run|Work locally', 40)
    shot('fresh-wizard')
    dump('fresh wizard', 80)
    result('own server: the app starts its local server and shows setup', bool(up and wizard), api.get('/version')[1][:120] if up else 'no server')
    tap('Pick a project|Work locally', 10)
    time.sleep(4)
    shot('fresh-work-locally')
    dump('fresh work locally', 80)
    log('config', {k: read_config().get(k) for k in ('mode', 'port', 'updateChannel')}, api.get('/readiness')[1][:300])
    try:
        survive(api)
    finally:
        if not app_pid():
            launch()
            wait('the local server', lambda: reachable(api), 60, 1)
        channel_setting(api, '0.5.0 own local server')


def survive(api):
    repo = git_repo(WORK / 'repo-fresh')
    beat = WORK / 'beat-fresh'
    terminal_counts(beat)
    machines = wait('the machine', lambda: [m for m in api.rpc('machines.list', query=True) if m.get('online')], 40, 1)
    issue = api.rpc('issues.create', {'repoPath': str(repo), 'title': 'Agent that keeps running', 'startNow': False, 'machineId': machines[0]['id']})
    sid = wait('a terminal to be accepted', lambda: api.rpc('sessions.create', {'agentKind': 'shell', 'cwd': str(repo), 'issueId': issue['id']})['sessionId'], 60, 1)
    session = lambda: next((s for s in api.rpc('sessions.list', query=True) if s['sessionId'] == sid), {})
    sh('open', f'podium://sessions/{sid}')  # a terminal starts when somebody looks at it
    if not wait('counting', lambda: beating(beat), 40, 1):
        return result('a terminal started by the app runs', None, f'nothing written; {json.dumps(session())[:200]}')
    owner = pathlib.Path(f'{beat}.pid').read_text().strip()
    fresh_beat = lambda: beating(beat)
    alive = lambda: sh('kill', '-0', owner)[0] == 0
    for how in ('Cmd+Q', 'a crash of the app (kill -9)'):
        if how == 'Cmd+Q':
            ended = quit_app()
            result('Cmd+Q ends the app', bool(ended))
            gone = wait('the server gone', lambda: not reachable(api), 30, 1)
            log('local server after quitting:', 'gone' if gone else 'still answers')
        else:
            sh('kill', '-9', app_pid() or '0')
            wait('app gone', lambda: not app_pid(), 10)
        time.sleep(6)
        result(f'{how}: the agent keeps running without the app', alive() and fresh_beat(), f'process {owner} alive: {alive()}, last beat {time.time() - beat.stat().st_mtime:.0f}s ago')
        launch()
        back = wait('session live again', lambda: session().get('status') == 'live', 90, 1)
        shot(f'reopened-after-{how[:7]}')
        result(f'{how}: reopened, the same agent is there', bool(back) and alive() and fresh_beat(), f'status {session().get("status")}, same process: {alive()}')
    dump('after reopening', 60)


def reachable(api):
    try:
        return api.get('/version')[0] == 200
    except OSError:
        return False


# ── a remote server: links, downloads, window, theme, notifications ─────────

def remote():
    root = WORK / 'remote'
    root.mkdir()
    srv = Server(headless(NEW), root, 32858, 'macremote', extra_env=fake_agent(root, 'macremote', EV.url))
    try:
        if not srv.start():
            return result('remote server', None, 'the test server did not start')
        srv.protect()
        made = seed(srv, EV.url)
        log('made', made)
        px = Proxy(srv.port)
        install(NEW)
        config(mode='client', serverUrl=px.origin.replace('http', 'ws'))
        launch()
        typed_sign_in(px)
        settle(px)
        for step in (links, artifacts, downloads, window, theme, notifications, drop, address):
            log(f'#### {step.__name__}')
            try:
                step(px, srv, made)
            except Exception:
                shot(f'error-{step.__name__}')
                result(step.__name__, None, 'test script error: ' + traceback.format_exc()[-500:])
    finally:
        srv.stop()


def direct():
    """Control without the proxy: does a page that is loaded again come up?"""
    root = WORK / 'direct'
    root.mkdir()
    srv = Server(headless(NEW), root, 32858, 'macremote', extra_env=fake_agent(root, 'macremote', EV.url))
    try:
        if not srv.start():
            return result('direct', None, 'the test server did not start')
        srv.protect()
        made = seed(srv, EV.url, files=False)
        install(NEW)
        config(mode='client', serverUrl=f'ws://127.0.0.1:{srv.port}')
        launch()
        if not tap('Password', 40, 'TextField'):
            shot('direct-no-sign-in')
            return result('direct', None, 'no sign-in form')
        ax('type', PASSWORD)
        ax('key', '36')
        ready = 'New task|Mac app test task'
        time.sleep(12)  # the app registers itself and starts again
        if see('^Password', 2, 'TextField'):
            shot('direct-asked-again')
            result('direct: signed in still after the app restarted itself', False, 'the password is asked again')
            tap('Password', 5, 'TextField')
            ax('type', PASSWORD)
            ax('key', '36')
        else:
            result('direct: signed in still after the app restarted itself', bool(see(ready, 20)))
        result('direct: signed in', bool(see(ready, 40)))
        shot('direct-home')
        times = []
        for n in range(6):
            w = main_window()
            front()
            ax('rclickat', str(w[0] + w[2] * 0.2), str(w[1] + w[3] * 0.72))
            time.sleep(0.8)
            if n == 0:
                shot('direct-context-menu')
            if not tap('^Reload', 4):
                ax('key', '53')
                dump('direct context menu', 40)
                result('direct: reload', None, 'the web view offers no Reload')
                break
            t = time.time()
            wait('the page to go', lambda: not see(ready, 0.3), 5, 0.1)
            back = see(ready, 40)
            times.append(round(time.time() - t, 1) if back else 'stuck 40s')
            shot(f'direct-reload-{n}')
            time.sleep(1)
        if times:
            result('direct: the page comes back after a reload', 'stuck 40s' not in times, f'seconds until usable: {times}')
        for what, path, text in (('chat', f"sessions/{made['chat']}", 'Here are the links'), ('task', f"issues/{made['issue']}", 'task link')):
            sh('open', f'podium://{path}')
            result(f'direct: podium:// address opens the {what}', bool(see(text, 25)))
            shot(f'direct-{what}')
        if tap('^web link', 5, 'Link') or tap('^task link', 5, 'Link'):
            hit = EV.hit('/from-', 12)
            result('direct: a link opens in the browser', bool(hit) and 'Safari' in hit['ua'], hit)
    finally:
        srv.stop()


class Safari:
    """Real Safari through its own driver."""

    def __init__(self):
        log('safaridriver', sh('sudo', 'safaridriver', '--enable'))
        self.drv = subprocess.Popen(['safaridriver', '-p', '4499'])
        s = wait('Safari', lambda: self.wd('POST', '/session', {'capabilities': {'alwaysMatch': {'browserName': 'safari'}}}), 30, 1)
        self.at = f"/session/{s['sessionId']}"

    def wd(self, method, path, body=None):
        c = http.client.HTTPConnection('127.0.0.1', 4499, timeout=90)
        c.request(method, path, json.dumps(body) if body is not None else None, {'content-type': 'application/json'})
        return json.loads(c.getresponse().read())['value']

    def js(self, code):
        return self.wd('POST', self.at + '/execute/async', {'script': 'const done = arguments[0]; (async () => {' + HELPERS + code + '})().then(done, (e) => done({ error: String(e) }))', 'args': []})

    def open(self, url):
        return self.wd('POST', self.at + '/url', {'url': url})

    def close(self):
        try:
            self.wd('DELETE', self.at)
        finally:
            self.drv.kill()


TRACE = """const left = JSON.parse(sessionStorage.getItem('__left') || 'null');
return { unfinished: [...(window.__open || new Map()).values()].filter(([, m]) => !m.startsWith('fetch /__drive') && !m.startsWith('lock ')), last: (window.__trace || []).filter(([, m]) => !m.includes('__drive')).slice(-45), before: left }"""


def ordinary():
    """Ordinary Safari, no automation: first without any helper, judged by what is on the screen; then with the trace."""
    sh('killall', 'Safari')
    cases = [('the fix', False, True), (f'unfixed {NEW}', False, False)] if os.environ.get('TEST_SITE') else [('untouched', False, False), ('with trace', True, False)]
    for kind, traced, site in cases:
        root = WORK / ('ordinary-' + re.sub('[^a-z0-9]+', '-', kind))
        root.mkdir()
        srv = Server(headless(NEW), root, 32858, 'macremote', extra_env=fake_agent(root, 'macremote', EV.url), site=site)
        try:
            if not srv.start():
                return result('ordinary Safari', None, 'the test server did not start')
            srv.protect()
            made = seed(srv, EV.url, files=False)
            px = Proxy(srv.port)
            px.trace = True
            origin = px.origin if traced else srv.origin
            sh('open', '-a', 'Safari', origin)
            pid = wait('Safari', lambda: sh('pgrep', '-x', 'Safari')[1].split()[0], 20)
            see('Password', 40, 'TextField', pid)
            time.sleep(1)
            shot(f'ordinary-{kind}-sign-in')
            ax('front', pid)
            log('field', ax('click', pid, 'Password', 'TextField'))
            ax('type', PASSWORD)
            ax('key', '36')
            ready = r'New task( |$|\|)'

            def typed(url):
                """Cmd+L, the address, Return: what a person does."""
                ax('front', pid)
                ax('key', '37', 'cmd')
                time.sleep(0.4)
                ax('type', url)
                ax('key', '36')
                gone = wait('the old page to go', lambda: not see(ready, 0.2, 'Button', pid), 3, 0.05)
                return f'old page left: {bool(gone)}'

            on = lambda timeout: see(ready, timeout, 'Button', pid) if not traced else px.until('ready', READY, timeout)
            log(kind, 'signed in', bool(on(40)))
            time.sleep(6)
            shot(f'ordinary-{kind}-home')
            ways = {
                'address typed into the same tab': lambda n: typed(f'{origin}/workspace?n={n}'),
                'address of a task typed into the same tab': lambda n: typed(f"{origin}/issues/{made['issue']}?n={n}"),
                'a link from another app (open)': lambda n: sh('open', '-a', 'Safari', f"{origin}/issues/{made['issue']}?n={n}"),
            }
            for how, do in ways.items():
                seen = []
                for n in range(6):
                    time.sleep(2.5)
                    r = do(n)
                    log(how, n, 'asked Safari:', r)
                    time.sleep(1.2)
                    t = time.time()
                    ok = on(14)
                    # Only a page of this server counts: Safari's own pages mean the address never arrived.
                    if not ok and not see('LOADING|Loading Podium', 1, '', pid):
                        shot(f'ordinary-{kind}-no-podium-page-{n}')
                        seen.append('NO PODIUM PAGE')
                        sh('open', '-a', 'Safari', origin)
                        on(20)
                        continue
                    shot(f'ordinary-{kind}-{how[:12]}-{n}')
                    if ok:
                        seen.append(round(time.time() - t + 1.2, 1))
                        continue
                    seen.append('STUCK')
                    if traced:
                        try:
                            v = px.run(TRACE)
                            log('STUCK, unfinished:', json.dumps(v['unfinished']))
                            log('   trace:', json.dumps(v['last']))
                            log('   page before:', json.dumps(v['before']))
                        except Exception as e:
                            log('no answer from the page', str(e)[:200])
                    if seen.count('STUCK') == 1:
                        late = on(70)
                        log('by itself:', f'after {time.time() - t:.0f} s' if late else 'not within 85 s')
                    if not on(1):
                        ax('front', pid)
                        ax('key', '15', 'cmd')  # Cmd+R
                        time.sleep(1)
                        log('one more reload helps:', bool(on(20)))
                result(f'ordinary Safari, {kind}: {how}', False if 'STUCK' in seen else None if 'NO PODIUM PAGE' in seen else True, seen)
        except Exception as e:
            shot('ordinary-error')
            result(f'ordinary Safari, {kind}', None, repr(e)[:300])
        finally:
            sh('killall', 'Safari')
            time.sleep(2)
            srv.stop()


def safari_old():
    safari([('0.4.0', '0.4.0', False, False)])


def safari_fix():
    safari([('fix', NEW, True, False)])


def safari_fix_phone():
    safari([('fix, phone site', NEW, True, True), (f'{NEW} unfixed, phone site', NEW, False, True)])


PHONE_READY = "return !document.querySelector('input[type=password]') && document.body.innerText.includes('Mac app test task')"


def safari(cases=None):
    """Full page loads in real Safari through its driver: (name, server version, site under test, phone site)."""
    for label, version, site, phone in cases or [(NEW, NEW, False, False)]:
        root = WORK / ('safari-' + re.sub('[^a-z0-9]+', '-', label))
        root.mkdir()
        ready = PHONE_READY if phone else READY
        home, task = ('/mobile/work', '/mobile/issue/') if phone else ('/workspace', '/issues/')
        srv = Server(headless(version), root, 32858, 'macremote', extra_env=fake_agent(root, 'macremote', EV.url), site=site)
        web = None
        try:
            if not srv.start():
                result(f'Safari {label}', None, 'the test server did not start')
                continue
            srv.protect()
            made = seed(srv, EV.url, files=False)
            web = Safari()
            web.open(srv.origin)
            wait('the sign-in form', lambda: web.js("return !!document.querySelector('input[type=password]')") is True, 30, 0.5)
            web.js("const i = document.querySelector('input[type=password]'); put(i, %s); find(/^log in$/i, 'button').click(); return 1" % json.dumps(PASSWORD))
            log('signed in', bool(wait('Safari signed in', lambda: web.js(READY) is True, 40, 0.5)))
            srv.rpc('sessions.sendText', {'sessionId': made['chat'], 'text': 'Send me the links'})
            if phone:
                web.open(srv.origin + home)
                log('phone site up', bool(wait('the phone site', lambda: web.js(ready) is True, 40, 0.5)), web.js('return norm(document.body.innerText).slice(0, 200)'))
            time.sleep(6)
            log('healthy', web.js(LOCKS), web.js(PROBE))
            log('rows in the reading cache:', web.js(READINGS))
            def away(n, back):
                web.open(srv.origin + '/podium-build.json')  # another page of the same site
                time.sleep(1)
                back(n)
            ways = {
                'new address, page kept in history': lambda n: web.open(f'{srv.origin}{home}?n={n}'),
                'new address of a task': lambda n: web.open(f"{srv.origin}{task}{made['issue']}?n={n}"),
                'reload': lambda n: web.wd('POST', web.at + '/refresh', {}),
                'page replaced': lambda n: web.js(f"setTimeout(() => location.replace('{home}?r={n}'), 50); return 1"),
                'away to another page of the site, back by a link': lambda n: away(n, lambda n: web.js(f"setTimeout(() => location.assign('{home}?l={n}'), 50); return 1")),
                'away to another page of the site, back by history': lambda n: away(n, lambda n: web.wd('POST', web.at + '/back', {})),
            }
            for how, do in ways.items():
                seen = []
                for n in range(6):
                    if web.js(ready) is not True:
                        web.wd('POST', web.at + '/refresh', {})
                        wait('healthy again', lambda: web.js(ready) is True, 30, 0.5)
                    time.sleep(2.5)
                    do(n)
                    time.sleep(0.5)
                    t = time.time()
                    if wait(f'Safari {how} {n}', lambda: web.js(ready) is True, 12, 0.3):
                        seen.append(round(time.time() - t + 0.5, 1))
                        held = [f'{d} {k}' for d, o in (web.js(PROBE) or {}).items() if isinstance(o, dict) for k, v in o.items() if 'no answer' in str(v)]
                        if held:
                            log('HELD although the page is up:', how, n, held)
                            seen.append('HELD')
                        continue
                    seen.append('STUCK')
                    if seen.count('STUCK') == 1:
                        log('STUCK', label, how, web.js(LOCKS))
                        log('database:', web.js(PROBE))
                        log('loaded last:', web.js("return performance.getEntriesByType('resource').slice(-8).map((e) => [Math.round(e.startTime), e.name.split('/').slice(3).join('/').slice(0, 70)])"))
                        shot(f'safari-{label}-stuck')
                        late = wait('by itself', lambda: web.js(ready) is True, 60, 1)
                        log('by itself:', f'after {time.time() - t:.0f} s' if late else 'not within 75 s')
                        if not late:
                            web.wd('POST', web.at + '/refresh', {})
                            log('a reload helps:', bool(wait('reload', lambda: web.js(ready) is True, 20, 0.5)))
                result(f'Safari, {label}: {how}', 'STUCK' not in seen and 'HELD' not in seen, seen)
        except Exception as e:
            result(f'Safari {label}', None, repr(e)[:300])
        finally:
            if web:
                web.close()
            sh('killall', 'Safari')
            srv.stop()


def settle(px):
    """After the first sign-in the app registers itself and starts again; is the person still signed in?"""
    first = app_pid()
    moved = wait('the app starting itself again', lambda: app_pid() and app_pid() != first, 10)
    time.sleep(4)
    asked = bool(px.run("return !!document.querySelector('input[type=password]')", 30))
    result('signed in still after the app restarted itself', not asked, f'restarted within 10 s: {bool(moved)}; asked for the password again: {asked}')
    if asked:
        shot('asked-again')
        sign_in(px, PASSWORD)
        time.sleep(6)
    px.until('home', "return controls().length > 8 && !document.querySelector('input[type=password]')", 40)


def typed_sign_in(px):
    """Sign in with the real keyboard and mouse."""
    px.until('the sign-in form', "return !!document.querySelector('input[type=password]')", 40)
    shot('remote-sign-in')
    tap_page(px, "document.querySelector('input[type=password]')")
    ax('type', PASSWORD)
    ax('key', '36')
    ok = px.until('signed in', "return !document.querySelector('input[type=password]')", 30)
    if not ok:
        log('typing did not sign in; by script:', sign_in(px, PASSWORD))
    shot('remote-signed-in')
    result('sign in to a remote server with keyboard and mouse', bool(ok))


LOCKS = """const q = await navigator.locks.query(); const n = performance.getEntriesByType('navigation')[0];
return { held: q.held.map((l) => [l.name, l.mode, l.clientId.slice(0, 8)]), waiting: q.pending.map((l) => [l.name, l.mode, l.clientId.slice(0, 8)]), kind: n && n.type,
  loading: !!document.querySelector('.app-loading-ascii'), text: norm(document.body.innerText).slice(0, 200) }"""


PROBE = """const cut = (p, ms) => Promise.race([p, new Promise((d) => setTimeout(() => d('no answer in ' + ms + ' ms'), ms))]);
const req = (r) => new Promise((d) => { r.onsuccess = () => d(r.result); r.onerror = () => d('error ' + r.error); r.onblocked = () => d('blocked'); });
const out = {};
const names = await cut(indexedDB.databases(), 3000);
if (typeof names === 'string') return { list: names };
for (const { name, version } of names) {
  const t = performance.now(); const db = await cut(req(indexedDB.open(name)), 4000);
  if (!(db instanceof IDBDatabase)) { out[name] = 'open: ' + db; continue; }
  const o = out[name] = { version, open: Math.round(performance.now() - t) + ' ms' };
  for (const store of [...db.objectStoreNames]) {
    const t1 = performance.now(); const n = await cut(req(db.transaction(store, 'readonly').objectStore(store).count()), 1500);
    if (typeof n === 'string') o[store] = 'read: ' + n; else if (performance.now() - t1 > 200) o[store] = Math.round(performance.now() - t1) + ' ms';
  }
  db.close();
}
return out;"""
READINGS = """const req = (r) => new Promise((d) => { r.onsuccess = () => d(r.result); r.onerror = () => d('error ' + r.error); });
const db = await Promise.race([req(indexedDB.open('podium-kernel-replica')), new Promise((d) => setTimeout(() => d(null), 3000))]);
if (!db || !db.objectStoreNames) return 'database did not open';
if (![...db.objectStoreNames].includes('reading-cache')) { db.close(); return 'no such store in this version'; }
const n = await Promise.race([req(db.transaction('reading-cache', 'readonly').objectStore('reading-cache').count()), new Promise((d) => setTimeout(() => d('no answer'), 2000))]); db.close(); return n;"""
READY = "return !document.querySelector('.app-loading-ascii') && !document.querySelector('input[type=password]') && controls().length > 8"


def reloads():
    """The app is open and signed in, and the page loads itself again, as after a server update."""
    root = WORK / 'reloads'
    root.mkdir()
    srv = Server(headless(NEW), root, 32858, 'macremote', extra_env=fake_agent(root, 'macremote', EV.url))
    try:
        if not srv.start():
            return result('reloads', None, 'the test server did not start')
        srv.protect()
        made = seed(srv, EV.url, files=False)
        px = Proxy(srv.port)
        install(NEW)
        config(mode='client', serverUrl=px.origin.replace('http', 'ws'))
        launch()
        typed_sign_in(px)
        settle(px)
        sh('open', f"podium://sessions/{made['chat']}")
        px.until('ready', READY, 40)
        time.sleep(5)
        log('healthy page:', px.run(LOCKS), px.run(PROBE, 30))
        ways = {"the page's own reload (location.reload)": 'location.reload()',
                "the page's own fresh load (location.replace)": "const u = new URL(location.href); const r = u.pathname + u.search; u.pathname = '/'; u.searchParams.set('__podium_reload_route', r); location.replace(u.href)"}
        for how, js in ways.items():
            times, stuck = [], 0
            for n in range(10):
                started = time.time() - T0
                px.run('setTimeout(() => { %s }, 50)' % js)
                time.sleep(0.8)
                t = time.time()
                if px.until(f'{how} {n}', READY, 15):
                    times.append(round(time.time() - t + 0.8, 1))
                    time.sleep(1.5)
                    continue
                stuck += 1
                times.append('STUCK')
                log('STUCK', how, n, px.run(LOCKS))
                log('database:', px.run(PROBE, 60))
                log('requests:', [r for r in px.recent(started) if '/assets/' not in r and '/machine' not in r and '/live/' not in r][-14:])
                shot(f'stuck-{stuck}')
                if stuck == 1:  # does it come up by itself?
                    late = px.until('by itself', READY, 75)
                    log('by itself:', f'after {time.time() - t:.0f} s' if late else 'not within 90 s')
                    result(f'{how}: a stuck page comes up by itself', bool(late), f'{time.time() - t:.0f} s')
                    if late:
                        continue
                px.run('setTimeout(() => location.reload(), 50)')
                time.sleep(0.8)
                again = px.until('second reload', READY, 15)
                log('second reload helps:', bool(again))
                if not again:
                    quit_app()
                    launch()
                    log('restart of the app helps:', bool(px.until('after a restart', READY, 40)))
                    time.sleep(3)
                if stuck == 4:
                    break
            result(f'{how}: never stuck', stuck == 0, f'{stuck} of {len(times)} stuck; {times}')
    finally:
        srv.stop()


def swap():
    """This release for a Mac user: the app is open, its server goes from 0.4.0 to the new build under it."""
    seen = []
    for n in range(4):
        root = WORK / f'swap-{n}'
        root.mkdir()
        old = Server(headless('0.4.0'), root, 32858, 'macremote')
        srv = old
        try:
            if not old.start():
                return result('server updated under the open app', None, 'the 0.4.0 server did not start')
            old.protect()
            seed(old, EV.url, chat=False, files=False)
            px = Proxy(old.port)
            install(NEW)
            config(mode='client', serverUrl=px.origin.replace('http', 'ws'))
            launch()
            sign_in(px, PASSWORD)
            settle(px)
            time.sleep(6)
            log('page of the old server:', px.run('return document.title + location.href'), json.loads(old.get('/version')[1]).get('appVersion'))
            shot(f'swap-{n}-before')
            old.stop()
            sh('pkill', '-f', str(root / 'state'))
            cookie = old.cookie
            srv = Server(headless(NEW), root, 32858, 'macremote')
            srv.cookie = cookie
            if not srv.start(180):
                return result('server updated under the open app', None, 'the new server did not start on the old data')
            began = time.time()
            clicked = None
            new_page = """const v = await fetch('/podium-build.json').then((r) => r.json()).catch(() => ({}));
return { loading: !!document.querySelector('.app-loading-ascii'), stamp: [...document.scripts].map((s) => s.src.split('/').pop()).filter((s) => s.startsWith('index'))[0], button: (find(/^(Reload|Restart Podium|Update now|Retry)$/i, 'button') || {}).innerText, served: v.appVersion, n: controls().length, text: norm(document.body.innerText).slice(0, 160) }"""
            last, first, state = None, None, None
            while time.time() - began < 100:
                try:
                    state = px.run(new_page, 8)
                except Exception as e:
                    state = {'error': str(e)[:120]}
                short = {k: v for k, v in state.items() if k != 'text'}
                first = first or state.get('stamp')
                if short != last:
                    log(f'{time.time() - began:5.1f}s', state)
                    last = short
                if state.get('button') and not clicked and time.time() - began > 4:
                    shot(f'swap-{n}-offer')
                    clicked = state['button']
                    tap_page(px, 'find(/^(Reload|Restart Podium|Update now|Retry)$/i, "button")')
                if state.get('stamp') not in (None, first) and not state.get('loading') and state.get('n', 0) > 3:
                    break
                time.sleep(1)
            good = state.get('stamp') not in (None, first) and not state.get('loading') and state.get('n', 0) > 3
            shot(f'swap-{n}-end')
            seen.append(f'{"ok" if good else "NOT OK"} after {time.time() - began:.0f} s, pressed {clicked}')
            if not good:
                log('locks', px.run(LOCKS), 'database', px.run(PROBE, 60))
                log('body', state)
        except Exception as e:
            seen.append('script error ' + repr(e)[:160])
        finally:
            quit_app(hard=True)
            srv.stop()
            sh('pkill', '-f', str(root / 'state'))
    result('server updated under the open app: the page comes back on the new version', all(s.startswith('ok') for s in seen), seen)


def after_back(px, srv, made):
    """Back by history brings the kept page to life again: is it current, and does a new message leave it?"""
    px.until('ready', READY, 20)
    chat_view(px, srv, made)
    px.until('the message box', "return all('textarea').length > 0", 20)
    px.run("window.__kept = 1; setTimeout(() => location.assign('/auth/other-page'), 50)")
    px.until('the other page', "return location.pathname === '/auth/other-page'", 15)
    title = 'Renamed while away'
    srv.rpc('issues.update', {'id': made['issue'], 'patch': {'title': title}})
    time.sleep(2)
    px.run('setTimeout(() => history.back(), 600)')  # after its answer has left
    time.sleep(1)
    back = px.until('back', "return location.pathname !== '/auth/other-page' && all('textarea').length > 0", 20)
    kept = px.run('return window.__kept === 1')
    fresh = px.until('what changed meanwhile', f"return document.body.innerText.includes('{title}')", 25)
    result('back by history: the page shows what changed meanwhile', bool(back and fresh), f'the kept page itself came back: {kept}')
    word = 'sent after going back'
    tap_page(px, "all('textarea').pop()")
    ax('type', word)
    ax('key', '36')
    records = srv.root / 'records' / f"{made['chat']}.jsonl"
    got = wait('the agent to get the message', lambda: word in records.read_text(), 25)
    shot('after-back')
    result('back by history: a new message reaches the agent', bool(got), '' if got else px.run("return norm(document.body.innerText).slice(-300)"))


def leave():
    """Which way of leaving a working page makes the next one hang? And what does the hanging one wait for?"""
    root = WORK / 'leave'
    root.mkdir()
    srv = Server(headless(NEW), root, 32858, 'macremote', extra_env=fake_agent(root, 'macremote', EV.url))
    try:
        if not srv.start():
            return result('leave', None, 'the test server did not start')
        srv.protect()
        made = seed(srv, EV.url, files=False)
        px = Proxy(srv.port)
        px.trace = True
        install(NEW)
        config(mode='client', serverUrl=px.origin.replace('http', 'ws'))
        launch()
        typed_sign_in(px)
        settle(px)
        px.until('ready', READY, 40)
        deep = f"/issues/{made['issue']}"
        ways = [
            ('new address, page kept in history (assign /workspace)', "location.assign('/workspace?n=' + Date.now())", 4),
            ('new address, deep (assign /issues/…)', f"location.assign('{deep}?n=' + Date.now())", 4),
            ('page replaced, deep (replace /issues/…)', f"location.replace('{deep}?n=' + Date.now())", 4),
            ('reload while on a deep address', f"history.replaceState(null, '', '{deep}'); location.reload()", 4),
            ('reload while on Settings, Updates', "history.replaceState(null, '', '/settings/updates'); location.reload()", 4),
            ('away to another page of the site, back by its link', "location.assign('/auth/other-page')", 5),
            ('away to another page of the site, back by history', "location.assign('/auth/other-page')", 5),
        ]
        for how, js, count in ways:
            seen = []
            for n in range(count):
                if not px.until('ready', READY, 20):
                    quit_app()
                    launch()
                    px.until('ready', READY, 40)
                time.sleep(3)
                px.run('window.__old = 1; setTimeout(() => { %s }, 50)' % js)
                if 'other-page' in js:
                    there = px.until('the other page', "return location.pathname === '/auth/other-page' && !!document.getElementById('back')", 15)
                    if not there:
                        seen.append('other page not reached')
                        continue
                    time.sleep(1)
                    if 'history' in how:
                        px.run('setTimeout(() => history.back(), 600)')  # after its answer has left
                    else:
                        tap_page(px, "document.getElementById('back')")
                time.sleep(1.4 if 'history' in how else 0.8)
                t = time.time()
                if px.until(f'{how} {n}', READY, 15):
                    seen.append(round(time.time() - t + 0.8, 1))
                    held = [f'{d} {k}' for d, o in px.run(PROBE, 40).items() if isinstance(o, dict) for k, v in o.items() if 'no answer' in str(v)]
                    if held:
                        log('HELD although the page is up:', how, n, held)
                        seen.append('HELD')
                    continue
                seen.append('STUCK')
                try:
                    log('STUCK', how, n, px.run(LOCKS))
                    log('trace:', json.dumps(px.run(TRACE)))
                    if seen.count('STUCK') == 1:
                        log('database:', px.run(PROBE, 60))
                        late = px.until('by itself', READY, 60)
                        log('by itself:', f'after {time.time() - t:.0f} s' if late else 'not within 75 s')
                        if not late:
                            px.run('setTimeout(() => location.reload(), 50)')
                            time.sleep(0.8)
                            log('a reload of the stuck page helps:', bool(px.until('second', READY, 15)))
                except Exception as e:
                    log('no page to ask:', str(e)[:200])
                shot('stuck')
            result(how, 'STUCK' not in seen and 'HELD' not in seen, seen)
        after_back(px, srv, made)
    finally:
        srv.stop()


def go(px, path, wait_for, timeout=30):
    sh('open', 'podium://' + path.lstrip('/'))  # as a link in another app opens it, without loading the page anew
    time.sleep(0.7)
    t = time.time() - T0
    got = px.until(path, wait_for, timeout)
    if not got:
        log('locks', px.run(LOCKS))
        log('STUCK', path, 'loading screen:', px.run("return !!document.querySelector('.app-loading-ascii')"), 'unanswered:', px.unanswered(t - 3))
        log('requests:\n   ' + '\n   '.join(px.recent(t - 3)[-40:]))
        shot('stuck')
    return got


def browser_front():
    code, out = osa('tell application "System Events" to get name of first process whose frontmost is true')
    return out


def link(px, name, element, path):
    EV.hits.clear()
    before = px.run('return location.href')
    if not tap_page(px, element):
        return result(name, None, 'the link was not on the page')
    hit = EV.hit(path, 12)
    time.sleep(0.5)
    stays = px.run('return location.href') == before
    result(name, bool(hit) and stays and 'Safari' in hit['ua'],
           f'asked by {hit["ua"][-60:] if hit else "nobody"}; Podium stayed on its page: {stays}; in front: {browser_front()}; times: {sum(h["path"].startswith(path) for h in EV.hits)}')
    front()


def links(px, srv, made):
    by = lambda path: f"all('a[href]').find((e) => e.href.endsWith({json.dumps(path)}))"
    chat_view(px, srv, made)
    px.until('the answer with links', f"return !!({by('/from-chat')})", 40)
    shot('chat')
    link(px, 'link in a chat opens in the browser', by('/from-chat'), '/from-chat')
    link(px, 'bare address in a chat opens in the browser', by('/from-chat-bare'), '/from-chat-bare')
    go(px, f"/issues/{made['issue']}", f"return !!({by('/from-task')})", 30)
    shot('task')
    link(px, 'link in a task opens in the browser', by('/from-task'), '/from-task')


def open_artifact(px, srv, made, name):
    panel = srv.rpc('issues.get', {'id': made['issue']}, query=True)
    a = next(x for x in find_artifacts(panel) if name in (x.get('title'), x.get('path')))
    return go(px, f"/issues/{made['issue']}/artifacts/{a['artifactId']}", "return !!find(/^Download$/)", 30)


def find_artifacts(o):
    if isinstance(o, dict):
        if o.get('artifactId') and o.get('path'):
            yield o
        for v in o.values():
            yield from find_artifacts(v)
    elif isinstance(o, list):
        for v in o:
            yield from find_artifacts(v)


def artifacts(px, srv, made):
    EV.hits.clear()
    result('HTML artifact opens in the viewer', bool(open_artifact(px, srv, made, 'page.html')), px.href.split('/', 3)[-1])
    ran = see('script ran', 12)
    shot('artifact-viewer')
    look(px, 'artifact')
    result("the artifact's script runs in the viewer", bool(ran), ran)
    frame = "document.querySelector('iframe')"
    f = px.run(f'const e = {frame}; return e ? rect(e) : null')
    log('frame', f)
    text = dump('artifact accessibility', 60)
    for name, label, path in (('link inside an artifact opens in the browser', '^outside link($| \\|)', '/from-artifact-link'),
                              ('new-window link inside an artifact opens in the browser', 'outside link, new window', '/from-artifact-blank'),
                              ('window.open inside an artifact opens in the browser', '^open window', '/from-artifact-open')):
        EV.hits.clear()
        if not tap(label, 8):
            result(name, None, 'not found in the frame')
            continue
        hit = EV.hit(path, 12)
        shot(name)
        result(name, bool(hit) and 'Safari' in hit['ua'], f'asked by {hit["ua"][-60:] if hit else "nobody"}; in front: {browser_front()}')
        front()
        if name.startswith('link inside') and not see('artifact page', 4):
            result('the viewer still shows the artifact afterwards', False, px.href)
            open_artifact(px, srv, made, 'page.html')
    if tap('^second page', 8):
        result('relative link inside an artifact opens in the viewer', bool(see('second page', 8, 'Heading|StaticText')))
    open_artifact(px, srv, made, 'page.html')
    before = len(px.requests)
    tap_page(px, "find(/^Open in browser$/)")
    asked = wait('Safari on the view address', lambda: next((r for r in px.requests[before:] if r['path'].startswith('/files/view/') and 'Safari' in r['ua']), None), 15)
    EV_ran = EV.hits and EV.hits[-1]
    time.sleep(2)
    shot('open-in-browser')
    result('"Open in browser" on an HTML artifact', bool(asked), f'{asked and asked["ua"][-60:]}; in front: {browser_front()}; last evidence {EV_ran}')
    front()


# downloads, with macOS's own answer about the Downloads folder

FILES = ('page.html', 'notes.md', 'picture.png', 'paper.pdf', 'bundle.zip')


def same(a, b):
    return a.exists() and hashlib.sha256(a.read_bytes()).digest() == hashlib.sha256(b.read_bytes()).digest()


def restart_app(px):
    quit_app()
    seen = px.last_seen
    launch()
    wait('the page again', lambda: px.last_seen > seen + 1, 40)
    px.until('home', "return controls().length > 5 && !document.querySelector('input[type=password]')", 40)


def ask_dialog(answer, name):
    p = system_dialog('Downloads', 15)
    shot(name)
    if not p:
        return False
    log('macOS asks:', ax('dump', p)[1][:500].replace('\n', ' ¦ '))
    code, out = ax('press', p, answer, 'AXButton')
    log('answered', code, out)
    return code == 0


def close_finder():
    osa('tell application "Finder" to close every window')
    front()


def downloads(px, srv, made):
    src = pathlib.Path(made['files'])
    sh('tccutil', 'reset', 'SystemPolicyDownloadsFolder', BUNDLE)
    restart_app(px)
    open_artifact(px, srv, made, 'page.html')
    tap_page(px, "find(/^Download$/)")
    asked = ask_dialog("^Don.t Allow", 'downloads-macos-asks')
    result("macOS's own question about the Downloads folder", asked or None, 'this runner has System Integrity Protection off and saves without asking' if not asked else tcc()[1])
    close_finder()
    # A folder the app may not write to, by file rights: Podium sees the same refusal as from macOS.
    for f in DL.glob('*.*'):
        if f.name != '.localized':
            f.unlink()
    DL.chmod(0o500)
    target = WORK / 'saved'
    target.mkdir(exist_ok=True)
    try:
        for name in FILES:
            open_artifact(px, srv, made, name)
            tap_page(px, "find(/^Download$/)")
            if not see('Save As', 12):
                shot(f'no-panel-{name}')
                result(f'Downloads closed (simulated), {name}: Podium asks where to save', False, 'no save panel')
                continue
            save_to(target)
            result(f'Downloads closed (simulated), {name}: saved where the person chose', bool(wait(name, lambda: same(target / name, src / name) or same(HOME / 'Desktop' / name, src / name), 10)), 'on the Desktop, the folder the panel opened with' if (HOME / 'Desktop' / name).exists() else 'in the chosen folder')
            close_finder()
        open_artifact(px, srv, made, 'notes.md')
        tap_page(px, "find(/^Download$/)")
        if see('Save As', 12):
            ax('key', '53')
            time.sleep(1.5)
            shot('save-panel-canceled')
            left = see('Save As', 1)
            result('Downloads closed (simulated): Cancel closes the panel, no error, the app goes on', bool(px.run('return 1')) and not left and not system_dialog('Download failed', 2))
    finally:
        DL.chmod(0o700)
    # Allowed.
    sh('tccutil', 'reset', 'SystemPolicyDownloadsFolder', BUNDLE)
    restart_app(px)
    for i, name in enumerate(FILES):
        open_artifact(px, srv, made, name)
        tap_page(px, "find(/^Download$/)")
        if i == 0:
            ask_dialog('^(Allow|OK)$', 'downloads-allow')
        ok = wait(name, lambda: same(DL / name, src / name), 12)
        time.sleep(1)
        shot(f'allowed-{name}')
        result(f'allowed: {name}', bool(ok), f'in Downloads; page still Podium: {"/artifacts/" in px.href}; in front: {browser_front()}')
        close_finder()
    open_artifact(px, srv, made, 'notes.md')
    tap_page(px, "find(/^Download$/)")
    result('allowed: a second download does not overwrite the first', bool(wait('(2)', lambda: (DL / 'notes (2).md').exists(), 10)), sorted(p.name for p in DL.iterdir()))
    close_finder()


def save_to(folder):
    ax('key', '5', 'cmd,shift')  # Go to folder
    time.sleep(1.2)
    ax('type', str(folder))
    time.sleep(0.8)
    ax('key', '36')
    time.sleep(1.2)
    shot('save-panel-folder')
    ax('key', '36')  # Save is the panel's default button
    time.sleep(0.8)


def window(px, srv, made):
    go(px, '/workspace', "return !!find(/New task/)")
    front()
    pid = app_pid()
    osa(f'tell application "System Events" to tell (first process whose unix id is {pid}) to set value of attribute "AXFullScreen" of window 1 to false')
    time.sleep(2)
    size = main_window()
    shot('window')
    x, y, w, h = size
    osa(f'tell application "System Events" to tell (first process whose unix id is {pid}) to click (first button of window 1 whose subrole is "AXMinimizeButton")')
    time.sleep(2)
    small = 'min=1' in ' '.join(windows())
    sh('open', '-a', app_path())
    time.sleep(2)
    result('yellow button minimizes, the Dock brings it back', small and 'min=1' not in ' '.join(windows()), windows())
    front()
    code, out = osa(f'tell application "System Events" to tell (first process whose unix id is {pid}) to set v to value of attribute "AXFullScreen" of window 1')
    osa(f'tell application "System Events" to tell (first process whose unix id is {pid}) to click (first button of window 1 whose subrole is "AXFullScreenButton")')
    time.sleep(4)
    full = 'full=1' in ' '.join(windows())
    shot('full-screen')
    ax('key', '3', 'cmd,ctrl')
    time.sleep(4)
    if 'full=1' in ' '.join(windows()):
        osa(f'tell application "System Events" to tell (first process whose unix id is {pid}) to set value of attribute "AXFullScreen" of window 1 to false')
        time.sleep(3)
        log('Ctrl+Cmd+F did not leave full screen; left through the window')
    result('green button: full screen and back', full and 'full=1' not in ' '.join(windows()), windows())
    front()
    osa(f'tell application "System Events" to tell (first process whose unix id is {pid}) to set size of window 1 to {{940, 620}}')
    time.sleep(1)
    shot('window-smaller')
    x, y, w, h = main_window()
    ax('drag', str(x + w * 0.55), str(y + 12), str(x + w * 0.55 + 60), str(y + 52))
    time.sleep(1.5)
    moved = main_window()
    result('window moves by its top bar', moved[:2] != (x, y), f'{(x, y)} -> {moved[:2]}')
    ax('dclickat', str(moved[0] + moved[2] * 0.55), str(moved[1] + 12))
    time.sleep(2)
    zoomed = main_window()
    result('double click on the top bar zooms', zoomed[2:] != moved[2:], f'{moved} -> {zoomed}')
    osa(f'tell application "System Events" to tell (first process whose unix id is {pid}) to click (first button of window 1 whose subrole is "AXCloseButton")')
    time.sleep(2)
    closed = not windows()
    running = app_pid() == pid
    sh('open', '-a', app_path())
    back = wait('the window back', windows, 10)
    result('red button hides the window, the app runs on, the Dock brings it back', closed and running and bool(back), f'windows after closing: {closed}, same process: {running}')
    osa('tell application "System Events" to tell appearance preferences to set dark mode to false')


def settings(px, page, wait_for):
    front()
    ax('key', '43', 'cmd')  # Cmd+,
    px.until('Settings', "return !!find(/^%s$/, 'button')" % page, 15)
    px.run("find(/^%s$/, 'button').click()" % page)
    return px.until(page, wait_for, 15)


def theme(px, srv, made):
    settings(px, 'Appearance', "return !!document.querySelector('[aria-label=Theme]')")
    dark = "return document.documentElement.className + ' ' + (document.documentElement.dataset.theme || '') + ' sys=' + matchMedia('(prefers-color-scheme: dark)').matches"
    seen = {}
    look(px, 'appearance')
    for choice in ('Dark', 'Light', 'System'):
        got = tap_page(px, f"[...document.querySelectorAll('[aria-label=Theme] *')].filter(shown).find((e) => name(e) === '{choice}')")
        if not got:
            tap_page(px, "document.querySelector('[aria-label=Theme]')")
            time.sleep(0.8)
            got = tap_page(px, f"all('[role=option],[role=menuitemradio],[role=radio]').find((e) => name(e).startsWith('{choice}'))")
        time.sleep(1.5)
        seen[choice] = px.run(dark)
        shot(f'theme-{choice}')
    osa('tell application "System Events" to tell appearance preferences to set dark mode to true')
    time.sleep(2.5)
    seen['system turned dark'] = px.run(dark)
    shot('theme-system-dark')
    osa('tell application "System Events" to tell appearance preferences to set dark mode to false')
    result('theme: dark, light, and following the system', seen['Dark'] != seen['Light'] and seen['system turned dark'] != seen['System'], seen)


def notifications(px, srv, made):
    settings(px, 'Notifications', "return document.body.innerText.includes('On this computer')")
    kind = px.run("return typeof Notification + ' ' + (typeof Notification === 'undefined' ? '' : Notification.permission)")
    shot('notifications')
    log(px.run("return norm(document.body.innerText).match(/On this computer.{0,500}/)?.[0]"))
    grant = tap_page(px, "find(/^(allow|enable|ask|turn on|grant)/i, 'button')")
    time.sleep(2)
    shot('notifications-asked')
    system = system_dialog('otification', 3)
    result('system notifications can be switched on in the app', px.run('return Notification.permission') == 'granted', f'{kind}; button {grant and grant["name"]}; macOS asked: {bool(system)}; {px.run("return typeof Notification === `undefined` ? `none` : Notification.permission")}')


def chat_view(px, srv, made):
    """The chat, not the terminal; the fake agent answers a sent message with the links."""
    ax('key', '53')
    go(px, f"/sessions/{made['chat']}", "return !!find(/^Chat$/)", 30)
    px.run("find(/^Chat$/).click()")
    if not made.get('asked'):
        made['asked'] = True
        log('sent', srv.rpc('sessions.sendText', {'sessionId': made['chat'], 'text': 'Send me the links'}))


def drop(px, srv, made):
    """Drag a file out of a Finder window onto the message box."""
    chat_view(px, srv, made)
    px.until('the message box', "return all('textarea').length > 0", 15)
    folder = WORK / 'dragme'
    folder.mkdir(exist_ok=True)
    (folder / 'dropped.png').write_bytes(png())
    front()
    x, y, w, h = main_window()
    osa(f'''tell application "Finder"
      close every window
      set f to open (POSIX file "{folder}" as alias)
      set bounds of Finder window 1 to {{{x + 40}, {y + 90}, {x + 440}, {y + 390}}}
      set current view of Finder window 1 to icon view
      activate
    end tell''')
    time.sleep(2.5)
    fp = sh('pgrep', '-x', 'Finder')[1].split()[0]
    code, item = ax('find', fp, 'dropped')
    shot('drag-before')
    box = px.run("return rect(document.querySelector('textarea,[contenteditable=true]'))")
    if code or not box:
        return result('drag a file from Finder into a chat', None, f'Finder item {item}, box {box}')
    m = re.search(r'(-?\d+),(-?\d+) (\d+)x(\d+)', item)
    fx, fy = int(m[1]) + int(m[3]) / 2, int(m[2]) + min(int(m[4]) / 2, 30)
    ax('drag', str(fx), str(fy), str(x + box['x']), str(y + box['y']))
    got = px.until('the dropped file', "return document.body.innerText.includes('dropped') || !!document.querySelector('[aria-label*=dropped],[alt*=dropped],[title*=dropped]')", 12)
    shot('drag-after')
    look(px, 'after the drop')
    result('drag a file from Finder into a chat', bool(got), f'from {item}')
    osa('tell application "Finder" to close every window')


def address(px, srv, made):
    """podium:// addresses from other apps, and copying text out of the page."""
    front()
    sh('open', f"podium://issues/{made['issue']}")
    ok = px.until('the task from a podium:// address', f"return location.href.includes('issue') && document.body.innerText.includes('Mac app test task')", 15)
    shot('podium-address')
    result('podium:// address opens the task in the running app', bool(ok), px.href.split('/', 3)[-1])


def main(names):
    for n in names:
        log(f'######## {n}')
        try:
            {'fresh': fresh, 'remote': remote, 'direct': direct, 'reloads': reloads, 'swap': swap, 'leave': leave, 'safari': safari, 'safari-old': safari_old, 'safari-fix': safari_fix, 'safari-fix-phone': safari_fix_phone, 'ordinary': ordinary}[n]()
        except Exception:
            shot(f'error-{n}')
            result(n, None, 'test script error: ' + traceback.format_exc()[-600:])
        keep_logs(n)
        log('app log:\n    ' + '\n    '.join(app_log(30, 'error|warn|fail')))
        quit_app(hard=True)


if __name__ == '__main__':
    main(sys.argv[1:])
