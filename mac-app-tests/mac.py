"""Handles for the signed app on a Mac: install, start, click, look, clean up."""
import plistlib, re
from rig import *

HERE = pathlib.Path(__file__).resolve().parent
WORK = pathlib.Path(os.environ.get('RUNNER_TEMP', '/tmp')) / 'macapp'
WORK.mkdir(parents=True, exist_ok=True)
HOME = pathlib.Path.home()
STATE = HOME / '.podium'
BUNDLE = 'app.podium.desktop'
AX = str(WORK / 'ax')
REL = 'https://github.com/madeinorbit/podium/releases/download'
# The build under test: what the edge channel offers now, unless the workflow names one.
NEW = os.environ.get('PODIUM_TEST_VERSION') or subprocess.run(
    ['curl', '-fsSL', '--retry', '3', f'{REL}/edge/VERSION'], capture_output=True, text=True, check=True).stdout.strip()
log('build under test:', NEW)


def sh(*cmd, timeout=60, check=False, **kw):
    p = subprocess.run([str(c) for c in cmd], capture_output=True, text=True, timeout=timeout, **kw)
    if check and p.returncode:
        raise RuntimeError(f'{cmd}: {p.returncode} {p.stdout}{p.stderr}')
    return p.returncode, (p.stdout + p.stderr).strip()


def ax(*a, timeout=40):
    try:
        return sh(AX, *a, timeout=timeout)
    except subprocess.TimeoutExpired:
        return 9, 'timeout'


def osa(script, timeout=20):
    try:
        return sh('osascript', '-e', script, timeout=timeout)
    except subprocess.TimeoutExpired:
        return 9, 'timeout'


SHOT = [len(list(OUT.glob("*.jpg")))]


def shot(name):
    SHOT[0] += 1
    f = OUT / f'{SHOT[0]:02d}-{re.sub(r"[^a-z0-9.]+", "-", name.lower())}.jpg'
    sh('screencapture', '-x', '-t', 'jpg', f, timeout=20)
    return f


def dmg(version):
    tag = 'edge' if version == NEW else f'v{version}'
    f = WORK / f'Podium_{version}_aarch64.dmg'
    if not f.exists():
        sh('curl', '-fsSL', '--retry', '3', '-o', f, f'{REL}/{tag}/{f.name}', timeout=240, check=True)
    return f


def headless(version):
    d = WORK / f'headless-{version}'
    if not d.exists():
        tag = 'edge' if version == NEW else f'v{version}'
        t = WORK / f'h-{version}.tgz'
        sh('curl', '-fsSL', '--retry', '3', '-o', t, f'{REL}/{tag}/podium-headless-darwin-arm64.tar.gz', timeout=240, check=True)
        d.mkdir()
        sh('tar', 'xzf', t, '-C', d, check=True)
    return d / 'headless'


def app_path():
    return next(iter(sorted(pathlib.Path('/Applications').glob('Podium*.app'))), None)


def installed_version():
    a = app_path()
    return plistlib.loads((a / 'Contents/Info.plist').read_bytes())['CFBundleShortVersionString'] if a else None


def install(version, quarantine=False, keep_state=False):
    """Copy the app out of its DMG into /Applications, as a person drags it."""
    quit_app(hard=True)
    if not keep_state:
        wipe()
    f = dmg(version)
    if quarantine:
        sh('xattr', '-w', 'com.apple.quarantine', f'0083;{int(time.time()):x};Safari;', f)
    old = app_path()
    if old:
        shutil.rmtree(old)
    if not quarantine:
        sh('xattr', '-d', 'com.apple.quarantine', f)
    mnt = WORK / f'mnt-{version}'
    mnt.mkdir(exist_ok=True)
    sh('hdiutil', 'attach', '-nobrowse', '-readonly', '-mountpoint', mnt, f, timeout=90, check=True)
    src = next(mnt.glob('*.app'))
    sh('ditto', src, f'/Applications/{src.name}', timeout=90, check=True)
    if quarantine:
        log('quarantine carried over by the copy:', sh('xattr', '-p', 'com.apple.quarantine', f'/Applications/{src.name}'))
        sh('xattr', '-rw', 'com.apple.quarantine', f'0083;{int(time.time()):x};Safari;', f'/Applications/{src.name}')
    listing = sorted(p.name for p in mnt.iterdir())
    sh('hdiutil', 'detach', mnt, '-force')
    log('installed', src.name, installed_version(), 'DMG holds', listing)
    return listing


def wipe():
    """This runner is thrown away after the job, so the app's own folders can go."""
    if os.environ.get('GITHUB_ACTIONS') != 'true':
        raise SystemExit('refusing to clear Podium folders outside a disposable runner')
    for p in [STATE, HOME / '.config/podium', HOME / f'Library/Application Support/{BUNDLE}', HOME / f'Library/WebKit/{BUNDLE}',
              HOME / f'Library/Caches/{BUNDLE}', HOME / f'Library/HTTPStorages/{BUNDLE}', HOME / f'Library/Saved Application State/{BUNDLE}.savedState']:
        shutil.rmtree(p, ignore_errors=True)
    sh('defaults', 'delete', BUNDLE)


def config(**kw):
    STATE.mkdir(mode=0o700, exist_ok=True)
    # With a version number, as every real file has: without it the background part rewrites the file.
    (STATE / 'config.json').write_text(json.dumps({'configVersion': 3, 'features': {'podium-development': True}, **kw}))


def read_config():
    try:
        return json.loads((STATE / 'config.json').read_text())
    except (OSError, ValueError):
        return {}


def app_pid():
    code, out = ax('pids')
    for l in out.splitlines():
        p = l.split()
        if len(p) > 1 and p[1] == BUNDLE:
            return p[0]
    return None


def launch(wait_window=40):
    sh('killall', 'UserNotificationCenter')  # a question left over from the last start is not this one's
    subprocess.Popen(['open', '-a', str(app_path())])  # does not return while macOS asks about a first start
    pid = wait('the app to run', app_pid, 20)
    if pid and wait_window:
        wait('the window', lambda: windows(pid), wait_window)
    return pid


def windows(pid=None):
    pid = pid or app_pid()
    if not pid:
        return []
    return [l for l in ax('windows', pid)[1].splitlines() if re.match(r'-?\d+ -?\d+ \d+ \d+', l)]


def main_window():
    """x, y, width, height of the largest window."""
    ws = [tuple(map(int, w.split('\t')[0].split())) for w in windows()]
    return max(ws, key=lambda w: w[2] * w[3]) if ws else None


def front():
    pid = app_pid()
    if pid:
        ax('front', pid)
        osa(f'tell application id "{BUNDLE}" to activate')
    return pid


def quit_app(hard=False):
    pid = app_pid()
    if pid and not hard:
        front()
        ax('key', '12', 'cmd')  # Cmd+Q
        if wait('the app to quit', lambda: not app_pid(), 30):
            return True
        log('Cmd+Q did not end the app')
        return False
    if pid:
        sh('kill', '-9', pid)
        wait('the app gone', lambda: not app_pid(), 10)
    sh('pkill', '-9', '-f', str(HOME / f'Library/Application Support/{BUNDLE}'))
    sh('pkill', '-9', '-f', 'macapp/beat-')
    sh('killall', 'UserNotificationCenter')  # its dialogs outlive an app that was killed
    time.sleep(1)
    return True


def dump(label, keep=60):
    pid = app_pid()
    text = ax('dump', pid)[1] if pid else 'app not running'
    (OUT / f'ax-{SHOT[0]:02d}-{re.sub(r"[^a-z0-9.]+", "-", label.lower())}.txt').write_text(text)
    lines = [re.sub(r'\t\S+ \S+\t', ' ', l.strip()) for l in text.splitlines() if re.search(r'AX(Button|Link|PopUp|Heading|RadioB|CheckB|TextF|StaticText)', l)]
    log(f'--- {label}: ' + ' ¦ '.join(l[:90] for l in lines[:keep]))
    return text


def see(pattern, timeout=20, role='', pid=None):
    """A control or text in the app's windows."""
    def look():
        p = pid or app_pid()
        code, out = ax('find', p, pattern, *([role] if role else [])) if p else (1, '')
        return out if code == 0 else None
    return wait(f'"{pattern}" on screen', look, timeout, 0.5)


def tap(pattern, timeout=20, role='', how='click', pid=None):
    """Click a control the app shows, with the real mouse."""
    if not see(pattern, timeout, role, pid):
        return None
    front() if not pid else None
    code, out = ax(how, pid or app_pid(), pattern, *([role] if role else []))
    log(how, pattern, '->', code, out[:120])
    return out if code == 0 else None


def tap_page(px, js_element):
    """A real mouse click on an element of the driven page. The web view fills the window."""
    r = px.run('const e = %s; return e ? rect(e) : null' % js_element)
    w = main_window()
    if not r or not w:
        log('no element or window for', js_element, r, w)
        return None
    front()
    ax('at', str(w[0] + r['x']), str(w[1] + r['y']))
    log('clicked', r['name'], 'at', round(w[0] + r['x']), round(w[1] + r['y']))
    return r


def app_log(n=25, grep=None):
    f = STATE / 'logs' / 'desktop-native.ndjson'
    if not f.exists():
        return []
    lines = f.read_text(errors='replace').splitlines()
    if grep:
        lines = [l for l in lines if re.search(grep, l, re.I)]
    out = []
    for l in lines[-n:]:
        try:
            d = json.loads(l)
            out.append(f"{d.get('ts') or d.get('time')} {d.get('level')} {d.get('msg') or d.get('message')}"[:400])
        except ValueError:
            out.append(l[:400])
    return out


def keep_logs(name, folder=STATE / 'logs'):
    """Copy the app's logs into the results; the run's logs are public, so mask what looks private."""
    d = OUT / f'logs-{name}'
    for f in folder.glob('*.ndjson') if folder.exists() else []:
        d.mkdir(exist_ok=True)
        text = f.read_text(errors='replace')[-400_000:]
        text = re.sub(r'(?i)((?:token|cookie|secret|password|authorization)"?\s*[:=]\s*"?)[^",\s]+', r'\1***', text)
        (d / f.name).write_text(text)


def panel_pid(pattern=None):
    """Processes that show macOS's own dialogs."""
    code, out = sh('pgrep', '-x', 'UserNotificationCenter|CoreServicesUIAgent|universalAccessAuthWarn|SecurityAgent')
    return out.split()


def system_dialog(pattern, timeout=15):
    """The pid of a system process that shows a dialog with this text."""
    def look():
        for p in panel_pid():
            code, out = ax('find', p, pattern)
            if code == 0:
                return p
        return None
    return wait(f'system dialog "{pattern}"', look, timeout, 0.5)


def tcc(service='kTCCServiceSystemPolicyDownloadsFolder'):
    db = HOME / 'Library/Application Support/com.apple.TCC/TCC.db'
    return sh('sqlite3', db, f"select client,auth_value,auth_reason from access where service='{service}'")


def tap_system(pattern, button, timeout=15):
    """Answer a dialog that a macOS process shows for the app."""
    p = system_dialog(pattern, timeout)
    if not p:
        return None
    log('dialog:', ' ¦ '.join(l.strip() for l in ax('dump', p)[1].splitlines() if 'Text' in l or 'Button' in l)[:500])
    code, out = ax('press', p, button, 'AXButton')
    log('pressed', button, code, out[:120])
    return code == 0


def terminal_counts(beat):
    """Every terminal Podium opens reads ~/.zshrc: the first one of a test starts counting."""
    text = (f'''if [ -n "$PODIUM_SESSION_ID" ] && [ ! -e {beat}.pid ]; then
  echo $$ > {beat}.pid; while true; do date +%s >> {beat}; sleep 1; done
fi
''')
    for name in ('.zshrc', '.bashrc', '.bash_profile'):  # this runner's shell is bash, a person's is zsh
        f = HOME / name
        own = f.read_text().split('# counting')[0] if f.exists() else ''
        f.write_text(own + '# counting\n' + text)


def beating(beat):
    return beat.exists() and time.time() - beat.stat().st_mtime < 4


def channel_setting(api, name):
    """Settings, Updates: what the person sees, and what the server says about it."""
    front()
    ax('key', '43', 'cmd')  # Cmd+,
    see('^Updates', 12)
    tap('^Updates', 5)
    see('Update channel|^Edge$', 10)
    time.sleep(1)
    shot(f'{name}-settings-updates')
    dump(f'{name} settings updates', 90)
    try:
        c = api.rpc('setup.channel', query=True)
    except Exception as e:
        c = {'error': repr(e)[:200]}
    log('server says about the channel:', c, '; config.json:', read_config().get('updateChannel'))
    tap('^Edge$', 5)
    time.sleep(2)
    shot(f'{name}-edge-clicked')
    after = api.rpc('setup.channel', query=True)
    result(f'{name}: the channel can be changed in Settings', after.get('channel') == 'edge' and not c.get('envForced'),
           f'before {c.get("channel")} from {c.get("channelSource")}, locked: {c.get("envForced")}; after clicking Edge: {after.get("channel")}')
    if after.get('channel') != 'edge':
        return False
    quit_app()
    launch()
    wait('the local server', lambda: api.get('/readiness')[0] == 200, 90, 1)
    again = api.rpc('setup.channel', query=True)
    result(f'{name}: edge chosen in Settings survives a restart of the app', again.get('channel') == 'edge',
           f'{again.get("channel")} from {again.get("channelSource")}, locked now: {again.get("envForced")}, config.json: {read_config().get("updateChannel")}')
    return again.get('channel') == 'edge'


def tcc_set(value, service='kTCCServiceSystemPolicyDownloadsFolder'):
    """Write the person's answer (0 refused, 2 allowed) into macOS's own privacy database, as the
    question would. Possible here because this runner has System Integrity Protection off."""
    db = HOME / 'Library/Application Support/com.apple.TCC/TCC.db'
    out = sh('sqlite3', db, 'insert or replace into access (service,client,client_type,auth_value,auth_reason,auth_version,'
             'indirect_object_identifier_type,indirect_object_identifier,flags,last_modified) values '
             f"('{service}','{BUNDLE}',0,{value},2,1,0,'UNUSED',0,{int(time.time())})")
    sh('killall', 'tccd')
    time.sleep(1)
    log('privacy database:', out, tcc(service))


def tcc_log(minutes=1):
    """What macOS's privacy service decided about Podium."""
    code, out = sh('log', 'show', '--last', f'{minutes}m', '--style', 'compact', '--predicate',
                   f'subsystem == "com.apple.TCC" AND eventMessage CONTAINS "{BUNDLE}"', timeout=60)
    lines = [l[:330] for l in out.splitlines() if re.search('Downloads|AUTHREQ|deny|denied|PROMPT', l)]
    log(f'privacy service, {len(lines)} lines:\n    ' + '\n    '.join(lines[-14:]))
