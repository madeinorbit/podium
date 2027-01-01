"""Temporary rig of the 0.5.0 Mac app tests (POD-9512): a throwaway Podium server with test
data, a proxy that can run steps inside the page the signed app shows, and a small web server
that writes down what a browser really asked for. Standard library only; Linux and macOS."""
import base64, http.client, http.server, json, os, pathlib, queue, secrets, select, shutil
import signal, socket, struct, subprocess, sys, threading, time, urllib.request, zipfile, zlib

T0 = time.time()
OUT = pathlib.Path(os.environ.get('OUT', 'results')).resolve()
OUT.mkdir(parents=True, exist_ok=True)
RESULTS = []
PASSWORD = secrets.token_urlsafe(16)  # lives only in this process; the server is thrown away


def log(*parts):
    line = f'[{time.time() - T0:7.1f}] ' + ' '.join(str(p) for p in parts)
    print(line, flush=True)
    with open(OUT / 'run.log', 'a') as f:
        f.write(line + '\n')


def result(name, ok, detail=''):
    """ok: True passed, False failed, None not tested."""
    word = {True: 'PASS', False: 'FAIL', None: 'NOT TESTED'}[ok]
    RESULTS.append((name, word, str(detail)))
    log(f'== {word}: {name} | {detail}')
    with open(OUT / 'results.tsv', 'a') as f:
        f.write(f'{word}\t{name}\t{detail}\n')
    return ok


def wait(what, fn, timeout=30, every=0.25):
    """The first truthy answer of fn, or None after the time is up."""
    end = time.time() + timeout
    last = None
    while time.time() < end:
        try:
            v = fn()
            if v:
                return v
        except Exception as e:  # not up yet
            last = e
        time.sleep(every)
    log(f'gave up waiting {timeout}s for {what}', f'({last!r})' if last else '')
    return None


# ── test files ───────────────────────────────────────────────────────────────

def png(width=40, height=30, rgb=(40, 120, 220)):
    raw = b''.join(b'\0' + bytes(rgb) * width for _ in range(height))
    chunk = lambda t, d: struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d))
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b''))


def pdf():
    objs = [b'<</Type/Catalog/Pages 2 0 R>>', b'<</Type/Pages/Kids[3 0 R]/Count 1>>',
            b'<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]>>']
    out, at = b'%PDF-1.4\n', []
    for i, o in enumerate(objs, 1):
        at.append(len(out))
        out += b'%d 0 obj' % i + o + b'endobj\n'
    x = len(out)
    out += b'xref\n0 4\n0000000000 65535 f \n' + b''.join(b'%010d 00000 n \n' % a for a in at)
    return out + b'trailer<</Size 4/Root 1 0 R>>\nstartxref\n%d\n%%%%EOF\n' % x


def make_files(folder, evidence):
    folder = pathlib.Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    (folder / 'second.html').write_text('<!doctype html><title>second</title><h1 id=s>second page</h1>')
    (folder / 'page.html').write_text(f'''<!doctype html><meta charset=utf-8><title>Test page</title>
<h1 id=h>artifact page</h1><p id=js>script did not run</p>
<p><a id=ext href="{evidence}/from-artifact-link">outside link</a></p>
<p><a id=blank target=_blank href="{evidence}/from-artifact-blank">outside link, new window</a></p>
<p><a id=rel href="second.html">second page</a></p>
<p><button id=open onclick="window.open('{evidence}/from-artifact-open')">open window</button></p>
<script>document.getElementById('js').textContent='script ran';
fetch('{evidence}/artifact-ran?ua='+encodeURIComponent(navigator.userAgent),{{mode:'no-cors'}}).catch(()=>{{}})</script>''')
    (folder / 'notes.md').write_text(f'# Notes\n\n[outside]({evidence}/from-markdown)\n')
    (folder / 'picture.png').write_bytes(png())
    (folder / 'paper.pdf').write_bytes(pdf())
    with zipfile.ZipFile(folder / 'bundle.zip', 'w') as z:
        z.writestr('inside.txt', 'zip content\n')
    return folder


# ── evidence server: what a browser asked for ───────────────────────────────

class Evidence:
    def __init__(self, port=0):
        self.hits = []
        outer = self

        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                outer.hits.append({'at': round(time.time() - T0, 1), 'path': self.path,
                                   'ua': self.headers.get('user-agent', '')})
                self.send_response(200)
                self.send_header('content-type', 'text/html')
                self.end_headers()
                self.wfile.write(b'<title>evidence</title>evidence page')

            def log_message(self, *a):
                pass
        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', port), H)
        self.port = self.server.server_address[1]
        self.url = f'http://127.0.0.1:{self.port}'
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def hit(self, path, timeout=15):
        return wait(f'request {path}', lambda: next((h for h in self.hits if h['path'].startswith(path)), None), timeout)


class Knock:
    """An https address whose server is gone: writes down who connects, then hangs up."""

    def __init__(self):
        self.times = []
        self.sock = socket.create_server(('127.0.0.1', 0))
        self.url = f'https://127.0.0.1:{self.sock.getsockname()[1]}'
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self):
        while True:
            c, _ = self.sock.accept()
            self.times.append(round(time.time() - T0, 1))
            c.close()


# ── Podium server from the published package ────────────────────────────────

class Server:
    def __init__(self, headless, root, port, instance, channel='edge', extra_env=None, site=True):
        self.bin = str(pathlib.Path(headless) / 'podium')
        self.port, self.root = port, pathlib.Path(root)
        self.origin = f'http://127.0.0.1:{port}'
        self.state = self.root / 'state'
        self.state.mkdir(parents=True, exist_ok=True)
        # No mode: started the way the desktop app starts it, the package sets itself up locally.
        if not (self.state / 'config.json').exists():  # a server started again on its own data keeps its settings
            (self.state / 'config.json').write_text(json.dumps(
                {'port': port, 'features': {'podium-development': True}, 'updateChannel': channel}))
        env = {k: v for k, v in os.environ.items() if not k.startswith('PODIUM_') and k != 'NOTIFY_SOCKET'}
        env.update(PODIUM_STATE_DIR=str(self.state), PODIUM_INSTANCE=instance, PODIUM_PORT=str(port),
                   PODIUM_DEVELOPMENT='1', PODIUM_ADOPT_STATE='1', PODIUM_NO_RELAY='1', PODIUM_TELEMETRY='off',
                   PODIUM_DESKTOP_SUPERVISED='1', PODIUM_HOME=str(headless), PODIUM_SUPERVISOR_PID=str(os.getpid()))
        env['PODIUM_VAULT_KEY_FILE'] = str(self.root / 'vault.key')  # beside its data: mac.wipe() clears ~/.config/podium
        env.update(extra_env or {})
        built = os.environ.get('TEST_SITE')  # a website built from a commit under test, served by the published server
        if built and site:
            env.update(PODIUM_WEB_DIR=str(pathlib.Path(built).resolve() / 'web/dist'), PODIUM_MOBILE_WEB_DIR=str(pathlib.Path(built).resolve() / 'mobile/dist'))
        self.env = env
        self.cookie = None
        self.proc = None

    def start(self, timeout=90):
        out = open(OUT / f'server-{self.port}.log', 'ab')
        self.proc = subprocess.Popen([self.bin, 'parent', '--takeover'], env=self.env, cwd=self.root,
                                     stdin=subprocess.DEVNULL, stdout=out, stderr=out, start_new_session=True)
        up = wait('server ready', lambda: self.get('/readiness')[0] == 200, timeout, 0.5)
        if up:
            log('website served:', self.get('/podium-build.json')[1][:200].replace('\n', ' '))
        log('server', self.origin, 'ready' if up else 'NOT READY', self.get('/readiness')[1][:300] if not up else '')
        return bool(up)

    def protect(self):
        """Give the open server a password, as Settings does, and sign in."""
        log('setPassword', self.rpc('auth.setPassword', {'next': PASSWORD}))
        self.login()
        try:
            log('setLoginRequired', self.rpc('auth.setLoginRequired', {'required': True, 'current': PASSWORD}))
        except RuntimeError as e:
            log(str(e)[:300])
        ok = self.login()
        log('auth status', self.get('/auth/status')[1][:300])
        return ok

    def get(self, path):
        c = http.client.HTTPConnection('127.0.0.1', self.port, timeout=10)
        c.request('GET', path, headers={'cookie': self.cookie} if self.cookie else {})
        r = c.getresponse()
        return r.status, r.read().decode('utf8', 'replace')

    def login(self):
        c = http.client.HTTPConnection('127.0.0.1', self.port, timeout=20)
        c.request('POST', '/auth/login', json.dumps({'password': PASSWORD}), {'content-type': 'application/json'})
        r = c.getresponse()
        body = r.read().decode('utf8', 'replace')
        cookies = [v.split(';')[0] for k, v in r.getheaders() if k.lower() == 'set-cookie']
        self.cookie = '; '.join(cookies) or None
        log('login', r.status, 'cookies:', len(cookies), '' if r.status == 200 else body[:200])
        return r.status == 200

    def rpc(self, name, data=None, query=False):
        c = http.client.HTTPConnection('127.0.0.1', self.port, timeout=60)
        headers = {'content-type': 'application/json'}
        if self.cookie:
            headers['cookie'] = self.cookie
        if query:
            suffix = '' if data is None else '?input=' + urllib.request.quote(json.dumps(data))
            c.request('GET', f'/trpc/{name}{suffix}', headers=headers)
        else:
            c.request('POST', f'/trpc/{name}', json.dumps({} if data is None else data), headers)
        r = c.getresponse()
        body = json.loads(r.read() or b'{}')
        if 'error' in body or r.status >= 400:
            raise RuntimeError(f'{name}: {r.status} {json.dumps(body)[:400]}')
        return body['result'].get('data')

    def cli(self, *args, timeout=60):
        env = dict(self.env)
        if self.cookie:
            env['PODIUM_SESSION_TOKEN'] = urllib.request.unquote(self.cookie.split('=', 1)[1].split(';')[0])
        p = subprocess.run([self.bin, *args], env=env, cwd=self.root, capture_output=True, text=True, timeout=timeout)
        return p.returncode, (p.stdout + p.stderr).strip()

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.send_signal(signal.SIGTERM)
            try:
                self.proc.wait(20)
            except subprocess.TimeoutExpired:
                os.killpg(self.proc.pid, signal.SIGKILL)


def git_repo(path):
    path = pathlib.Path(path)
    path.mkdir(parents=True, exist_ok=True)
    (path / 'readme.txt').write_text('test repository\n')
    g = lambda *a: subprocess.run(['git', '-C', str(path), '-c', 'user.name=Tester',
                                   '-c', 'user.email=person@example.com', *a], check=True, capture_output=True)
    g('init', '-q', '-b', 'main')
    g('add', '.')
    g('commit', '-q', '-m', 'first')
    return path


# ── driving proxy ───────────────────────────────────────────────────────────

DRIVE_JS = b'''(() => { if (window.__drive) return; window.__drive = 1; let n = 0;
const loop = async () => { for (;;) { try {
  const r = await fetch('/__drive/next?href=' + encodeURIComponent(location.href), { cache: 'no-store' });
  if (r.status === 200) { const id = await r.text(); await new Promise((done) => { const s = document.createElement('script');
    s.src = '/__drive/step/' + id + '.js'; s.onload = s.onerror = done; document.head.append(s); }); }
} catch { await new Promise((d) => setTimeout(d, 500)); } } }; loop(); })();'''


TRACE_JS = br'''(() => { if (window.__trace) return; const log = window.__trace = []; const open = window.__open = new Map(); let n = 0;
const T = (m) => { if (log.length < 900) log.push([Math.round(performance.now()), m]); };
const start = (m) => { const id = ++n; open.set(id, [Math.round(performance.now()), m]); T('+' + id + ' ' + m); return (end) => { if (open.delete(id)) T('-' + id + ' ' + (end || 'done')); }; };
const cut = (u) => { try { return new URL(u, location.href).pathname.slice(0, 70); } catch { return String(u).slice(0, 70); } };
const wrapP = (o, k, label) => { if (!o || typeof o[k] !== 'function') return; const f = o[k]; o[k] = function (...a) { const e = start(label(a)); let r; try { r = f.apply(this, a); } catch (x) { e('threw ' + x); throw x; }
  if (r && r.then) r.then(() => e(), (x) => e('failed ' + x)); else e(); return r; }; };
const io = IDBFactory.prototype.open; IDBFactory.prototype.open = function (name, v) { const e = start('idb open ' + String(name).slice(0, 40) + ' v' + v); const r = io.apply(this, arguments);
  r.addEventListener('success', () => e('opened')); r.addEventListener('error', () => e('error ' + r.error)); r.addEventListener('blocked', () => T('idb open BLOCKED')); r.addEventListener('upgradeneeded', () => T('idb upgrade')); return r; };
const tr = IDBDatabase.prototype.transaction; IDBDatabase.prototype.transaction = function (st, mode) { const t = tr.apply(this, arguments); const e = start('idb ' + (mode || 'readonly') + ' [' + [].concat(typeof st === 'string' ? st : [...st]).join(',') + ']');
  t.addEventListener('complete', () => e('complete')); t.addEventListener('abort', () => e('abort ' + t.error)); return t; };
const cl = IDBDatabase.prototype.close; IDBDatabase.prototype.close = function () { T('idb close ' + this.name.slice(0, 40)); return cl.apply(this, arguments); };
const W = window.Worker; if (W) window.Worker = new Proxy(W, { construct(t, a) { const e = start('worker ' + cut(a[0])); const w = new t(...a); w.addEventListener('message', () => e('answers')); w.addEventListener('error', (x) => e('error ' + x.message)); return w; } });
if (navigator.locks) wrapP(LockManager.prototype, 'request', (a) => 'lock ' + String(a[0]).slice(0, 40));
if (navigator.storage) for (const k of ['persist', 'persisted', 'estimate', 'getDirectory']) wrapP(StorageManager.prototype, k, () => 'storage.' + k);
if (window.CacheStorage) for (const k of ['open', 'match', 'keys', 'delete', 'has']) wrapP(CacheStorage.prototype, k, (a) => 'caches.' + k + ' ' + cut(a[0] && a[0].url || a[0]));
if (navigator.serviceWorker) { T('service worker controls: ' + !!navigator.serviceWorker.controller); for (const k of ['register', 'getRegistration', 'getRegistrations']) wrapP(ServiceWorkerContainer.prototype, k, (a) => 'sw.' + k);
  navigator.serviceWorker.addEventListener('controllerchange', () => T('sw controllerchange')); }
wrapP(window, 'fetch', (a) => 'fetch ' + cut(a[0] && a[0].url || a[0]));
for (const k of ['pagehide', 'pageshow', 'freeze', 'resume', 'beforeunload', 'visibilitychange']) (k === 'freeze' || k === 'resume' || k === 'visibilitychange' ? document : window).addEventListener(k, (e) => { T(k + (e.persisted === undefined ? '' : ' persisted=' + e.persisted));
  if (k === 'pagehide') try { sessionStorage.setItem('__left', JSON.stringify({ at: new Date().toISOString(), href: location.pathname + location.search, persisted: e.persisted, open: [...open.values()].slice(-25), last: log.slice(-12) })); } catch {} }, true);
})();'''


class Proxy:
    """Passes everything through to the server. Adds one same-origin script to the app's own page,
    so the page's content rules stay as the server sent them. Files and artifacts are untouched."""

    def __init__(self, target_port, port=0):
        self.target = target_port
        self.steps, self.open, self.answers, self.requests = {}, [], {}, []
        self.seq, self.last_seen, self.href = 0, 0, ''
        self.no_page = self.trace = False
        self.sock = socket.create_server(('127.0.0.1', port), backlog=64)
        self.port = self.sock.getsockname()[1]
        self.origin = f'http://127.0.0.1:{self.port}'
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self):
        while True:
            c, _ = self.sock.accept()
            threading.Thread(target=self._serve, args=(c,), daemon=True).start()

    @staticmethod
    def _head(s):
        data = b''
        while b'\r\n\r\n' not in data:
            more = s.recv(65536)
            if not more:
                return None, b''
            data += more
        head, rest = data.split(b'\r\n\r\n', 1)
        return head, rest

    def _answer(self, c, status, body=b'', kind='text/plain'):
        c.sendall(f'HTTP/1.1 {status}\r\ncontent-type: {kind}\r\ncontent-length: {len(body)}\r\n'
                  'cache-control: no-store\r\nconnection: close\r\n\r\n'.encode() + body)

    def _serve(self, c):
        entry = None
        try:
            head, rest = self._head(c)
            if head is None:
                return
            lines = head.split(b'\r\n')
            method, path, _ = lines[0].decode('latin1').split(' ', 2)
            headers = [l.decode('latin1').split(': ', 1) if b': ' in l else l.decode('latin1').split(':', 1) for l in lines[1:]]
            h = {k.lower(): v for k, v in headers}
            if path.startswith('/auth/other-page'):  # another page of the same site, as hosted /account is
                return self._answer(c, '200 OK', b'<!doctype html><title>account</title><script src="/__drive.js"></script>'
                                    b'<h1>another page of this site</h1><a id=back href="/workspace">back to the workspace</a>', 'text/html')
            if path.startswith('/__drive'):
                return self._drive(c, method, path, h, rest)
            entry = {'at': round(time.time() - T0, 1), 'method': method, 'path': path, 'ua': h.get('user-agent', ''), 'status': None, 'end': None}
            self.requests.append(entry)
            up = socket.create_connection(('127.0.0.1', self.target), timeout=20)
            up.settimeout(None)
            upgrade = h.get('upgrade', '').lower() == 'websocket'
            page = method == 'GET' and not path.startswith('/files/') and (
                'text/html' in h.get('accept', '') or path.split('?')[0] in ('/', '/index.html'))  # the offline cache asks for */*
            keep = [(k, v) for k, v in headers if upgrade or k.lower() not in ('connection', 'accept-encoding')]
            if not upgrade:
                keep += [('connection', 'close')] + ([] if page else [('accept-encoding', h.get('accept-encoding', 'identity'))])
            up.sendall(lines[0] + b'\r\n' + ''.join(f'{k}: {v}\r\n' for k, v in keep).encode('latin1') + b'\r\n' + rest)
            if page and self.no_page:
                up.close()
                entry['status'] = 'refused'
                self._answer(c, '503 Service Unavailable', b'<title>no page</title>no page', 'text/html')
            elif page:
                entry['status'] = 'page'
                self._page(c, up)
            elif upgrade:
                head, rest = self._head(up)  # the server's answer to the socket request, kept when it refuses
                if head is None:
                    return
                entry['status'] = head.split(b'\r\n')[0].decode('latin1')[9:60]
                if b' 101 ' not in head.split(b'\r\n')[0]:
                    entry['refusal'] = rest[:300].decode('utf8', 'replace')
                c.sendall(head + b'\r\n\r\n' + rest)
                self._pipe(c, up)
            else:
                self._once(c, up, entry)
            entry['end'] = round(time.time() - T0, 1)
        except OSError as e:
            if entry:
                entry['end'], entry['status'] = round(time.time() - T0, 1), f"{entry['status']} {e!r}"[:80]
        finally:
            c.close()

    def _once(self, c, up, entry):
        """One request, one answer, then both connections close: the web view may not reuse one."""
        def body():  # what is left of the request's body; also notices a page that went away
            try:
                while (d := c.recv(65536)):
                    up.sendall(d)
                up.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        threading.Thread(target=body, daemon=True).start()
        try:
            head, rest = self._head(up)
            if head is None:
                return
            lines = head.split(b'\r\n')
            entry['status'] = lines[0].decode('latin1').split(' ')[1]
            keep = [l for l in lines[1:] if l.split(b':')[0].lower() not in (b'connection', b'keep-alive')]
            c.sendall(b'\r\n'.join([lines[0], *keep, b'connection: close']) + b'\r\n\r\n' + rest)
            while (d := up.recv(65536)):
                c.sendall(d)
        finally:
            up.close()
            try:
                c.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def refusals(self):
        """Socket requests the server turned down, each kind once with its count."""
        seen = {}
        for r in self.requests:
            if r.get('refusal') is not None:
                k = f"{r['path'].split('?')[0]} {r['status']} {r['refusal']}"
                seen.setdefault(k, [r['at'], 0])[1] += 1
        return [f'from {at} s, {n} times: {k}' for k, (at, n) in seen.items()]

    def unanswered(self, since=0):
        return [f"{r['at']} {r['method']} {r['path'][:110]} status={r['status']}" for r in self.requests if r['end'] is None and r['at'] >= since]

    def recent(self, since):
        return [f"{r['at']}-{r['end']} {r['method']} {r['path'][:90]} {r['status']}" for r in self.requests if r['at'] >= since]

    @staticmethod
    def _pipe(a, b):
        def one(x, y):
            try:
                while (d := x.recv(65536)):
                    y.sendall(d)
            except OSError:
                pass
            for s in (x, y):
                try:
                    s.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
        t = threading.Thread(target=one, args=(a, b), daemon=True)
        t.start()
        one(b, a)
        b.close()

    def _page(self, c, up):
        r = http.client.HTTPResponse(up)
        r.begin()
        body = r.read()
        kind = r.getheader('content-type', '')
        if r.status == 200 and 'text/html' in kind and b'</head>' in body:
            # Before the page's own scripts, so the trace sees everything they open.
            body = body.replace(b'<head>', b'<head><script src="/__drive.js"></script>', 1)
        out = f'HTTP/1.1 {r.status} {r.reason}\r\n'
        for k, v in r.getheaders():
            if k.lower() not in ('content-length', 'transfer-encoding', 'connection', 'etag'):
                out += f'{k}: {v}\r\n'
        c.sendall((out + f'content-length: {len(body)}\r\nconnection: close\r\n\r\n').encode('latin1') + body)
        up.close()

    def _drive(self, c, method, path, h, rest):
        if path == '/__drive.js':
            return self._answer(c, '200 OK', TRACE_JS + b';\n' + DRIVE_JS if self.trace else DRIVE_JS, 'text/javascript')
        if path.startswith('/__drive/next'):
            self.last_seen = time.time()
            self.href = urllib.request.unquote(path.split('href=', 1)[-1])
            # Offered until some page has fetched it: a page that was just left still asks here.
            end = time.time() + 4
            while time.time() < end:
                if self.open:
                    return self._answer(c, '200 OK', str(self.open[0]).encode())
                time.sleep(0.05)
            return self._answer(c, '204 No Content')
        if path.startswith('/__drive/step/'):
            n = int(path.rsplit('/', 1)[1].split('.')[0])
            if n not in self.open:
                return self._answer(c, '200 OK', b'', 'text/javascript')
            self.open.remove(n)
            js = ('(async () => { let a; try { a = { v: await (async () => {' + self.steps[n] + '\n})() } } catch (e) { a = { e: String(e && e.stack || e) } }'
                  f" await fetch('/__drive/answer/{n}', {{ method: 'POST', body: JSON.stringify(a) }}) }})()")
            return self._answer(c, '200 OK', js.encode(), 'text/javascript')
        if path.startswith('/__drive/answer/'):
            size = int(h.get('content-length', 0))
            while len(rest) < size:
                rest += c.recv(65536)
            self.answers[int(path.rsplit('/', 1)[1])] = json.loads(rest or b'{}')
        self._answer(c, '200 OK')

    def run(self, js, timeout=20):
        """Run the body of an async function in the page; its return value comes back as JSON."""
        self.seq += 1
        n = self.seq
        self.steps[n] = HELPERS + js
        self.open.append(n)
        end = time.time() + timeout
        while time.time() < end:
            if n in self.answers:
                a = self.answers.pop(n)
                if 'e' in a:
                    raise RuntimeError(a['e'][:500])
                return a.get('v')
            time.sleep(0.05)
        if n in self.open:
            self.open.remove(n)
        raise TimeoutError(f'page step {n} not answered in {timeout}s (page seen {time.time() - self.last_seen:.0f}s ago at {self.href})')

    def until(self, what, js, timeout=30):
        return wait(what, lambda: self.run(js, 10), timeout, 0.3)


HELPERS = '''
const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
const name = (e) => norm(e.getAttribute('aria-label') || e.innerText || e.title || e.placeholder);
const all = (sel) => [...document.querySelectorAll(sel)].filter(shown);
const find = (re, sel = 'button,a,[role=button],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],input,textarea') => all(sel).find((e) => re.test(name(e)) || re.test(norm(e.title)));
const rect = (e) => { e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, name: name(e).slice(0, 80) }; };
const put = (e, v) => { const p = e instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement; Object.getOwnPropertyDescriptor(p.prototype, 'value').set.call(e, v); e.dispatchEvent(new Event('input', { bubbles: true })); };
const controls = () => all('button,a,[role=button],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],input,textarea,h1,h2,h3').map((e) => (e.getAttribute('role') || e.tagName.toLowerCase()) + ':' + name(e).slice(0, 70)).slice(0, 160);
'''
