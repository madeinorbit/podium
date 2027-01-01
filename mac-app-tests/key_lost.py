"""The vault key file of a new server disappears (POD-9512, temporary): what do real connections meet?
key_lost.py <headless folder>: (a) as soon as the port answers, before its machine is online, 3 times,
and once right after the password as mac.wipe() did; (b) once the machine is online, 3 times."""
import base64, collections, http.client, json, os, pathlib, shutil, sys, tempfile, threading, time
from rig import Server, log, result, wait


def dial(srv, path):
    """The answer to a real socket request, with the refusal's text."""
    c = http.client.HTTPConnection('127.0.0.1', srv.port, timeout=20)
    c.request('GET', path + '?cap=sync.http.v1', headers={
        'connection': 'Upgrade', 'upgrade': 'websocket', 'sec-websocket-version': '13', 'cookie': srv.cookie or '',
        'sec-websocket-key': base64.b64encode(os.urandom(16)).decode(), 'origin': srv.origin})
    r = c.getresponse()
    text = '' if r.status == 101 else r.read(200).decode('utf8', 'replace')
    c.close()
    return f'{r.status} {text}'[:150]


def look(srv):
    seen = {p: dial(srv, p) for p in ('/machine', '/daemon', '/client', '/feed')}
    seen['/readiness'] = srv.get('/readiness')[1][:75]
    return seen


def online(srv):
    return any(m.get('online') for m in srv.rpc('machines.list', query=True))


def one(when, n, port, headless, base):
    name = f'{when} {n}'
    srv = Server(headless, base / f'{when[0]}{n}', port, f'keylost{port}')
    key = srv.root / 'vault.key'
    try:
        if not srv.start():
            return result(name, None, 'the server did not start')
        if when.startswith('a, port'):
            log(name, 'key there:', key.exists())
            key.unlink()
        srv.protect()
        if when.startswith('a, password'):
            key.unlink()
        if when.startswith('b'):
            up = wait('its machine online', lambda: online(srv), 40, 0.5)
            log(name, 'before:', bool(up), json.dumps(look(srv)))
            key.unlink()
        time.sleep(20)
        now = look(srv)
        result(name, True, f'machine online: {online(srv)}; ' + json.dumps(now))
        log(name, 'parts:', json.dumps(json.loads(srv.get('/version')[1]).get('components'))[:600])
    except Exception as e:
        result(name, None, repr(e)[:300])
    finally:
        srv.stop()
        said = collections.Counter()
        for f in (srv.state / 'logs').glob('*.ndjson'):
            for line in f.read_text(errors='replace').splitlines():
                e = json.loads(line)
                if e['level'] in ('warn', 'error'):
                    said[f"{e.get('role')}: {e['msg'][:90]} | {str((e.get('err') or {}).get('message', ''))[:110]}"] += 1
        log(name, 'log:\n    ' + '\n    '.join(f'{k} x {t}' for t, k in said.most_common(9)))


base = pathlib.Path(tempfile.mkdtemp(prefix='start-'))
try:
    for batch in ([('a, port answers', i) for i in range(3)] + [('a, password set', 0)], [('b, machine online', i) for i in range(3)]):
        ts = [threading.Thread(target=one, args=(w, i, 33400 + len(batch) * 10 + k, sys.argv[1], base)) for k, (w, i) in enumerate(batch)]
        for t in ts:
            t.start()
        for t in ts:
            t.join()
finally:
    shutil.rmtree(base, ignore_errors=True)
