"""U2: the installed older app finds 0.5.0, installs it and comes back as 0.5.0."""
import sys, traceback
from mac import *
from seed import *
from scenarios_page import look, sign_in
from server_start import state

EV = Evidence()


def local_api(port=18787):
    s = object.__new__(Server)
    s.port, s.cookie, s.root, s.origin = port, None, WORK / 'local', f'http://127.0.0.1:{port}'
    s.root.mkdir(exist_ok=True)
    return s


def updated(name, before_pid, timeout=300, during=None, target=NEW):
    """Wait for the new app on disk and running; `during` runs in between."""
    t = time.time()
    last_shot = [0]

    def done():
        if during:
            during()
        if time.time() - last_shot[0] > 20:
            last_shot[0] = time.time()
            shot(f'{name}-updating')
        return installed_version() == target and app_pid() and app_pid() != before_pid
    ok = wait(f'{name}: {target} installed and running', done, timeout, 1.5)
    if ok:
        wait('its window', lambda: windows(), 60, 1)
        time.sleep(3)
    code, sign = sh('codesign', '--verify', '--deep', '--strict', app_path()) if app_path() else (1, 'no app')
    shot(f'{name}-after')
    dump(f'{name} after', 40)
    log('app log:\n    ' + '\n    '.join(app_log(30, 'updat|version|launch|error|warn')))
    result(f'{name}: app replaced itself and restarted', bool(ok),
           f'on disk {installed_version()}, running {bool(app_pid())}, window {len(windows())}, {time.time() - t:.0f}s, signature {"valid" if code == 0 else sign[:120]}')
    return bool(ok)


def native_dialog(name, target, timeout=40):
    """The app's own question, which appears when the page did not take over updates."""
    t = time.time()
    seen = system_dialog(re.escape(target) + ' is available', timeout)
    shot(f'{name}-own-dialog')
    result(f'{name}: the app offers {target} itself', bool(seen), f'{time.time() - t:.0f}s after the window' if seen else 'no dialog')
    return seen


def hosted(version, mode='client', channel='edge', target=NEW):
    name = f'hosted {version} {mode} {channel}'
    install(version)
    config(mode=mode, serverUrl='wss://api.podium.do', updateChannel=channel)
    pid = launch()
    if native_dialog(name, target):
        result(f'{name}: "Install and restart" can be pressed', tap_system('is available', '^Install and restart'))
        updated(name, pid, target=target)
        dump(f'{name} page', 30)
        log('config after', read_config())


def daemon(version):
    hosted(version, mode='daemon')


def stable(version):
    """The real stable channel, which offers the last stable release."""
    hosted(version, channel='stable', target='0.4.0')


def dead_feed(version):
    name = f'dead dev feed {version}'
    install(version)
    gone = Knock()
    config(mode='client', serverUrl='wss://api.podium.do', updateChannel='dev', updateFeedEndpoint=f'{gone.url}/updates/feed/dev/latest.json')
    launch()
    asked = wait('the old app to ask the dead feed', lambda: gone.times, 25)
    seen = system_dialog('is available', 5)
    shot(name)
    log('\n    '.join(app_log(12, 'updat')))
    result(f'{name}: old app asks only the dead feed and offers nothing (known)', bool(asked) and not seen, f'connections: {gone.times}, dialog: {bool(seen)}')
    gone.times.clear()
    install(NEW, keep_state=True)
    launch()
    asked = wait('0.5.0 to ask the dead feed', lambda: gone.times, 18)
    log('\n    '.join(app_log(12, 'updat|channel|error|warn')))
    shot(f'{name}-0.5.0-installed-over')
    result(f'{name}: 0.5.0 installed over it no longer asks the dead feed', not asked and bool(windows()), f'connections: {gone.times}, window: {len(windows())}, channel in config: {read_config().get("updateChannel")}')
    # Control: with a server of one's own the same app must still ask the dev feed, else silence proves nothing.
    quit_app(hard=True)
    config(mode='client', serverUrl='ws://127.0.0.1:9', updateChannel='dev', updateFeedEndpoint=f'{gone.url}/updates/feed/dev/latest.json')
    launch()
    asked = wait('the control to ask', lambda: gone.times, 25)
    result(f'{name}: control, 0.5.0 with its own server does ask that feed', bool(asked) or None, f'connections: {gone.times}')


class Gap(threading.Thread):
    """Every 50 ms: which background process owns the control file the app needs, and does it live?"""

    def __init__(self):
        super().__init__(daemon=True)
        self.on, self.seen = True, []

    def run(self):
        f = STATE / 'runtime/machine-update-control.json'
        while self.on:
            try:
                d = json.loads(f.read_text())
                try:
                    s = socket.socket(socket.AF_UNIX)
                    s.settimeout(1)
                    s.connect(d['socketPath'])
                    now = f'process {d["pid"]} answers'
                except OSError as e:
                    now = f'process {d["pid"]} does not answer ({e.strerror})'
                finally:
                    s.close()
            except (OSError, ValueError):
                now = 'no control file'
            if not self.seen or self.seen[-1][1] != now:
                self.seen.append((round(time.time() - T0, 2), now))
            time.sleep(0.05)


def paired(version):
    """As on a Mac that runs agents for hosted Podium: paired as a machine, and a page that cannot
    take over updates (here: the page is withheld), so the app's own dialog has to do it."""
    name = f'paired machine, own dialog {version}'
    root = WORK / f'paired-{version}'
    root.mkdir()
    srv = Server(headless(NEW), root, 32858, 'macremote')
    try:
        if not srv.start():
            return result(name, None, 'the test server did not start')
        srv.protect()
        px = Proxy(srv.port)
        install(version)
        log('after the install', state(srv))
        config(mode='daemon', serverUrl=px.origin.replace('http', 'ws'), pairCode=srv.rpc('machines.pairingCode')['code'], updateChannel='edge')
        launch()
        me = lambda: [m for m in srv.rpc('machines.list', query=True) if m.get('online')]
        sign_in(px, PASSWORD)
        if not wait('this Mac online as a second machine', lambda: len(me()) > 1, 60, 1):
            log('server says:', srv.get('/readiness')[1][:400])
            log('machines:', json.dumps(srv.rpc('machines.list', query=True))[:900])
            log('refused sockets:', px.refusals())
            return result(name, None, f'this Mac was not paired; the server refused: {px.refusals()}'[:400])
        time.sleep(6)
        log('machines online', len(me()))
        quit_app(hard=True)
        for folder in ('WebKit', 'Caches', 'HTTPStorages'):  # the saved copy of the page would take over the update
            shutil.rmtree(HOME / f'Library/{folder}/{BUNDLE}', ignore_errors=True)
        px.no_page = True
        for attempt, pause in (('at once', 0), ('after 40 s', 40)):
            gap = Gap()
            launch()
            gap.start()
            pid = app_pid()
            if not native_dialog(f'{name}, {attempt}', NEW):
                gap.on = False
                return
            time.sleep(pause)
            pressed = round(time.time() - T0, 2)
            tap_system('is available', '^Install and restart')
            ok = updated(f'{name}, pressed {attempt}', pid, 45)
            gap.on = False
            log(f'pressed at {pressed}; control file:', gap.seen)
            log('\n    '.join(app_log(4, 'updat')))
            if ok:
                return
            quit_app(hard=True)
    finally:
        log('server parts:', srv.get('/version')[1][:1500])
        keep_logs(f'paired-{version}')
        keep_logs(f'paired-{version}-server', srv.state / 'logs')
        quit_app(hard=True)
        srv.stop()


def joined(version):
    """The app whose Mac is also a machine of the server ("Add this machine")."""
    remote(version, joined=True)


def remote(version, joined=False):
    name = f'own remote server {version}' + (', joined as a machine' if joined else '')
    root = WORK / f'remote-{version}-{joined}'
    root.mkdir()
    srv = Server(headless(NEW), root, 32858, 'macremote')
    try:
        if not srv.start():
            return result(name, None, 'the test server did not start')
        srv.protect()
        seed(srv, EV.url, chat=False, files=False)
        px = Proxy(srv.port)
        install(version)
        address = px.origin.replace('http', 'ws')
        if joined:
            code = srv.rpc('machines.pairingCode')['code']
            config(mode='daemon', serverUrl=address, pairCode=code)  # what "Add this machine" saves
        else:
            config(mode='client', serverUrl=address)
        launch()
        log('signed in', sign_in(px, PASSWORD))
        # The app registers itself after the sign-in and starts again at once.
        time.sleep(8)
        again = px.run("return !!document.querySelector('input[type=password]')", 20)
        result(f'{name}: signed in still after the app restarted itself', not again)
        if again:
            sign_in(px, PASSWORD)
        if joined:
            there = wait('this Mac online as a second machine', lambda: len([m for m in srv.rpc('machines.list', query=True) if m.get('online')]) > 1, 45, 1)
            log('machines online', [(m.get('id', '')[:8], m.get('online')) for m in srv.rpc('machines.list', query=True)], 'refused sockets:', px.refusals())
            result(f'{name}: this Mac is online on the new server', bool(there), px.refusals())
        time.sleep(3)
        px.run("setTimeout(() => location.assign('/workspace'), 50)")
        px.until('the workspace', "return !location.search.includes('activation') && controls().length > 8", 30)
        shot(f'{name}-page')
        look(px, name)
        dump(name)
        seen = px.until('the update offer', "const e = find(/^(Restart Podium|Update now|Install)/i, 'button'); return e && name(e)", 60)
        native = system_dialog('is available', 1)
        shot(f'{name}-offer')
        log('body', px.run('return norm(document.body.innerText).slice(0, 900)'))
        result(f'{name}: update offered', bool(seen or native), f'page button: {seen}; own dialog: {native}')
        pid = app_pid()
        gap = Gap()
        gap.start()
        if seen:
            tap_page(px, "find(/^(Restart Podium|Update now|Install)/i, 'button')")
        elif native:
            tap_system('is available', '^Install and restart')
        else:
            return
        pressed = []

        def finish_card():
            """'Restart to finish ... Restart Podium' is the next click a person is offered."""
            if installed_version() == NEW:
                return
            label = px.run("const e = find(/^Restart Podium/i, 'button'); return e && name(e)", 4)
            if label:
                shot(f'{name}-restart-to-finish')
                pressed.append(round(time.time() - T0, 1))
                tap_page(px, "find(/^Restart Podium/i, 'button')")
        failed = None
        if seen:
            def ended():
                if px.run("return !!find(/^Restart Podium/i, 'button')", 4):
                    return 'needs one more click'
                if installed_version() == NEW:
                    return 'installed'
                return px.run("const t = norm(document.body.innerText); return /Update failed/.test(t) ? t.match(/Update failed.{0,300}/)[0] : null", 4)
            failed = wait('the end of the update', ended, 120, 0.1)
            at = round(time.time() - T0, 2)
            if failed == 'needs one more click':
                log(f'at {at}: the card asks for one more click; control file:', gap.seen)
                gap.on = False
                result(f'{name}: installs without a further click', False, 'card: Restart to finish')
                finish_card()
                updated(f'{name}, Restart Podium pressed', pid, 90)
                return
            failed = None if failed == 'installed' else failed
            time.sleep(6)
            log(f'end seen at {at}: {failed or "installed"}; control file:', gap.seen)
        gap.on = False
        if failed and installed_version() != NEW:
            shot(f'{name}-update-failed')
            result(f'{name}: the first try installs the app', False, failed)
            log('control file', sorted(p.name for p in (STATE / 'runtime').iterdir()))
            tap_page(px, "find(/^Technical details/) || all('summary').find((e) => /Technical/.test(name(e)))")
            time.sleep(1)
            log('details', px.run("return norm(document.body.innerText).match(/Technical details.{0,500}/)?.[0]"))
            tap_page(px, "find(/^Close$/, 'button')")
            time.sleep(1)
            osa(f'tell application "System Events" to tell (first process whose unix id is {app_pid()}) to click menu item "Check for Updates…" of menu 1 of menu bar item 2 of menu bar 1')
            time.sleep(4)
            shot(f'{name}-menu-check')
            again = px.until('a second offer', "const e = find(/^(Restart Podium|Update now|Try again|Retry)/i, 'button'); return e && name(e)", 20)
            shot(f'{name}-second-offer')
            look(px, f'{name} second offer')
            result(f'{name}: a second try is offered', bool(again), again)
            if again:
                tap_page(px, "find(/^(Restart Podium|Update now|Try again|Retry)/i, 'button')")
            if not again or not updated(f'{name}, second try', pid, 90, finish_card):
                # As the message says: restart Podium, then check again.
                quit_app()
                pid = launch()
                if updated(f'{name}, after a restart', pid, 45, finish_card):
                    return
                third = px.until('an offer after the restart', "const e = find(/^(Restart Podium|Update now)/i, 'button'); return e && name(e)", 60)
                shot(f'{name}-offer-after-restart')
                result(f'{name}: offered again after restarting Podium', bool(third), third)
                if third:
                    tap_page(px, "find(/^(Restart Podium|Update now)/i, 'button')")
                    updated(f'{name}, after restart', pid, 120)
            return
        if updated(name, pid):
            v = px.until('the page back and signed in', "return document.readyState === 'complete' && !document.querySelector('input[type=password]') && controls().length > 5", 60)
            look(px, f'{name} after update')
            result(f'{name}: still signed in to the server after the update', bool(v), px.href)
    finally:
        keep_logs(name.replace(' ', '-'))
        quit_app(hard=True)
        srv.stop()


def localstable(version):
    """Untouched settings: the real stable channel offers the last stable release."""
    local(version, 'stable', '0.4.0')


def local(version, channel='edge', target=NEW):
    name = f'own local server {version} {channel}'
    beat = WORK / f'beat-{version}-{channel}'
    install(version)
    terminal_counts(beat)
    if version not in ('0.3.1', '0.4.0'):  # since 0.5.0 the first window asks where to work
        config(mode='all-in-one', updateChannel=channel)
    launch()
    api = local_api()
    wait('the local server', lambda: api.get('/readiness')[0] == 200, 90, 1)
    shot(f'{name}-first-start')
    made = {}
    try:
        repo = git_repo(WORK / f'repo-{version}-{channel}')
        machines = wait('the machine', lambda: [m for m in api.rpc('machines.list', query=True) if m.get('online')], 40, 1)
        issue = api.rpc('issues.create', {'repoPath': str(repo), 'title': 'Made before the update', 'startNow': False, 'machineId': machines[0]['id']})
        made['issue'] = issue['id']
        # The machine reads online a moment before its daemon is linked; until then a session is refused.
        made['shell'] = wait('a terminal to be accepted', lambda: api.rpc('sessions.create', {'agentKind': 'shell', 'cwd': str(repo), 'issueId': issue['id']})['sessionId'], 60, 1)
        sh('open', f"podium://sessions/{made['shell']}")  # a terminal starts when somebody looks at it
        made['beat'] = bool(wait('the terminal counting', lambda: beating(beat), 30, 1))
    except Exception as e:
        log('seeding failed', repr(e)[:500])
    log('made', made)
    if not made.get('shell'):
        result(f'{name}: test data made', None, 'no terminal could be started; the rest was not tested')
        return
    # With data in it the app starts into the normal window, not into first-time setup.
    quit_app()
    launch()
    wait('the local server', lambda: api.get('/readiness')[0] == 200, 90, 1)
    see('Made before the update|New task', 30)
    if channel == 'edge' and not channel_setting(api, name):
        quit_app()
        config(**{**read_config(), 'updateChannel': 'edge'})  # what `podium channel edge` writes
        log('channel set to edge in config.json, app restarted')
        launch()
        wait('the local server', lambda: api.get('/readiness')[0] == 200, 90, 1)
    pid = app_pid()
    time.sleep(3)
    ax('key', '53')  # Settings is open again after the restart and covers the update card
    close_settings()
    if not see(r'^Update now|^Restart Podium', 25, 'Button'):
        osa(f'tell application "System Events" to tell (first process whose unix id is {pid}) to click menu item "Check for Updates…" of menu 1 of menu bar item 2 of menu bar 1')
    offered = see(r'^Update now|^Restart Podium', 35, 'Button')
    shot(f'{name}-offer')
    dump(f'{name} offer', 90)
    result(f'{name}: update offered', bool(offered), offered or 'no offer in 60s')
    if not offered:
        return
    if not tap(r'^Update now', 5, 'Button'):
        tap(r'^Restart Podium', 5, 'Button')

    def during():
        if installed_version() != target:
            code, out = ax('find', app_pid() or '0', r'^Restart Podium', 'Button')
            if code == 0:
                shot(f'{name}-restart-button')
                tap(r'^Restart Podium', 3, 'Button')
    if updated(name, pid, 300, during, target):
        v = wait('the new server', lambda: json.loads(api.get('/version')[1]).get('appVersion') == target, 90, 1)
        result(f'{name}: the local server runs {target}', bool(v), api.get('/version')[1][:160])
        try:
            wait('its data', lambda: api.get('/readiness')[0] == 200, 60, 1)
            title = api.rpc('issues.get', {'id': made['issue']}, query=True) if made.get('issue') else None
            result(f'{name}: the task from before is there', bool(title), json.dumps(title)[:120])
        except Exception as e:
            result(f'{name}: the task from before is there', None, repr(e)[:200])
        if made.get('beat'):
            result(f'{name}: the terminal kept running through the update', beating(beat), f'last beat {time.time() - beat.stat().st_mtime:.0f}s ago')
        t = time.time()
        on = wait('this Mac online again', lambda: [m for m in api.rpc('machines.list', query=True) if m.get('online')], 60, 0.5)
        result(f'{name}: this Mac comes back online by itself', bool(on), f'{time.time() - t:.0f}s after the new app was seen')
        # "Online" can be the updater alone; a session is only accepted once the daemon is linked too.
        new = wait('a new terminal to be accepted', lambda: api.rpc('sessions.create', {'agentKind': 'shell', 'cwd': str(repo), 'issueId': made['issue']})['sessionId'], 60, 0.5)
        result(f'{name}: a new terminal can be started on it', bool(new), f'{time.time() - t:.0f}s after the new app was seen')
        calm = wait('the page to stop saying offline', lambda: app_pid() and ax('find', app_pid(), 'paired but offline')[0] != 0, 20, 1)
        result(f'{name}: the page does not call this Mac offline', bool(calm))
        shot(f'{name}-online')
        log('state', sorted(p.name for p in STATE.iterdir()))
        dump(f'{name} end', 60)


def close_settings():
    """While Settings is open, the update card is on the screen but not reachable for a script.
    Pressed, not clicked: the card lies over the button."""
    for _ in range(4):
        time.sleep(1.5)
        if ax('find', app_pid() or '0', '^Close settings', 'Button')[0] != 0:
            return
        log('Settings still open, closing it', ax('press', app_pid(), '^Close settings', 'Button'))


def port_open(port):
    try:
        socket.create_connection(('127.0.0.1', port), timeout=2).close()
        return True
    except OSError:
        return False


def leftover(version):
    """A newer app over an older one: at its start it puts its own server in place, also when an
    earlier start was cut off and left half a copy behind (POD-9572, shared code with Windows)."""
    payload = HOME / f'Library/Application Support/{BUNDLE}/payload'
    staged = payload.with_name('payload.prepared')
    api = local_api()
    runs = lambda: json.loads(api.get('/version')[1]).get('appVersion')
    for case in ('half a copy without a name',):  # the other two passed on edge.5
        name = f'own local server {version}, new app copied over it, {case}'
        install(version)
        config(mode='all-in-one', updateChannel='edge')
        launch()
        before = wait('the old local server', runs, 90, 1)
        # With work in it the app shows its normal window, and with it any update offer.
        repo = git_repo(WORK / f'repo-leftover-{version}')
        there = wait('the machine', lambda: [m for m in api.rpc('machines.list', query=True) if m.get('online')], 40, 1)
        issue = wait('a task', lambda: api.rpc('issues.create', {'repoPath': str(repo), 'title': 'Made before the update', 'startNow': False, 'machineId': there[0]['id']}), 20, 1)
        shell = wait('a terminal to be accepted', lambda: api.rpc('sessions.create', {'agentKind': 'shell', 'cwd': str(repo), 'issueId': issue['id']})['sessionId'], 60, 1)
        log('made', issue and issue['id'], shell)
        quit_app()
        wait('the old server gone', lambda: not port_open(18787), 30, 1)
        time.sleep(3)
        if before != version:
            result(name, None, f'the old server said {before!r}')
            continue
        if case != 'nothing left behind':
            (staged / 'headless').mkdir(parents=True)
            (staged / 'headless/VERSION').write_text('half a copy')
            if 'own' in case:
                (staged / 'desktop-startup').write_text('')
        install(NEW, keep_state=True)
        launch()
        t = time.time()
        now = wait('a local server', runs, 120, 1)
        took = f'{time.time() - t:.0f}s'
        shot(name)
        said = [l for l in app_log(60) if 'payload startup' in l]
        log(name, 'server', now, 'half copy still there', staged.exists(), said)
        ok = now == NEW and not staged.exists()
        if 'without' in case and not ok:
            # Kept on purpose: it could be another updater's work. Does the app offer a way out, and does it work?
            close_settings()
            offer = see(r'^Update now|^Restart Podium', 60, 'Button')
            shot(f'{name} offer')
            dump(f'{name} offer', 60)
            result(f'{name}: the old server stays, the app offers the update', bool(offer), f'server {now}; {offer}; {said[-1:]}')
            if offer:
                tap(r'^Update now|^Restart Podium', 5, 'Button')
                then = wait('the new local server', lambda: runs() == NEW, 150, 1)
                shot(f'{name} after')
                dump(f'{name} after', 60)
                log('updater said', app_log(40, 'update|payload|error|warn'))
                result(f'{name}: the offered update brings the new server', bool(then), f'server {wait("an answer", runs, 20, 1)}, half copy still there: {staged.exists()}')
        else:
            result(name, ok, f'server {now} after {took}, half copy still there: {staged.exists()}; {said[-1:]}')


def main(names):
    for spec in names:
        what, version = spec.split(':')
        log(f'######## {what} {version}')
        try:
            {'hosted': hosted, 'daemon': daemon, 'stable': stable, 'dead': dead_feed, 'remote': remote, 'joined': joined, 'paired': paired, 'local': local, 'leftover': leftover, 'localstable': localstable}[what](version)
        except Exception:
            result(f'{what} {version}', None, 'test script error: ' + traceback.format_exc()[-600:])
            shot(f'error-{what}-{version}')
        keep_logs(f'{what}-{version}')
        quit_app(hard=True)


if __name__ == '__main__':
    main(sys.argv[1:])
