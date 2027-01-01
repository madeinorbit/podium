"""Does the server's machine process stay up on a brand-new server? (POD-9512, temporary)
server_start.py <headless folder> <rounds>: each round starts three fresh servers one after the
other: password set at once, password set once the machine is online, no password at all."""
import json, pathlib, re, shutil, sys, tempfile, threading, time
from rig import OUT, Server, log, result, wait

SECRET = re.compile(r'(?i)((?:token|cookie|secret|password|authorization|hash)"?\s*[:=]\s*"?)[^",\s]+')


def state(srv):
    """What a machine's and an app's connection would meet now."""
    seen = {p: srv.get(p)[0] for p in ('/daemon', '/client', '/feed', '/readiness')}
    try:
        seen['online'] = sum(1 for m in srv.rpc('machines.list', query=True) if m.get('online'))
    except Exception as e:
        seen['online'] = str(e)[:80]
    return seen


def one(kind, n, headless, base):
    name = f'{kind} {n}'
    srv = Server(headless, base / name.replace(' ', '-'), 33100 + n * 10 + KINDS.index(kind), f'start{n}{KINDS.index(kind)}')
    t = time.time()
    try:
        if not srv.start():
            return result(name, None, 'the server did not start')
        if kind == 'later':
            wait('its machine online', lambda: state(srv)['online'] == 1, 40, 0.5)
        if kind != 'open':
            srv.protect()
            srv.rpc('machines.pairingCode')
        last = None
        while time.time() - t < 45:
            now = state(srv)
            if now != last:
                log(name, f'{time.time() - t:.1f} s', json.dumps(now))
                last = now
            time.sleep(0.5)
        log(name, 'parts:', srv.get('/version')[1][:1500])
        result(name, last['/daemon'] != 503 and last['online'] == 1, json.dumps(last))
    finally:
        srv.stop()
        for f in sorted((srv.state / 'logs').glob('*.ndjson')):
            text = SECRET.sub(r'\1***', f.read_text(errors='replace'))[-300_000:]
            to = OUT / 'logs-start' / name.replace(' ', '-')
            to.mkdir(parents=True, exist_ok=True)
            (to / f.name).write_text(text)


KINDS = ['at once', 'later', 'open']


def quiet(n, side, headless, base):
    """As in the failing runs: password at once, then nobody asks the server anything for a while."""
    lost = n < 0  # the key file is taken away at once, as mac.wipe() did to the earlier servers
    name = f'key file lost {side}' if lost else f'quiet {n}-{side}'
    n = abs(n)
    srv = Server(headless, base / name.replace(' ', '-'), 33300 + n * 10 + side, f'quiet{n}{side}')
    good = True
    try:
        if not srv.start():
            return result(name, None, 'the server did not start')
        if not lost:
            time.sleep(side * 0.4)  # the password meets another moment of the children's start
        srv.protect()
        srv.rpc('machines.pairingCode')
        if lost:
            time.sleep(side * 0.5)
            (srv.root / 'vault.key').unlink()
        time.sleep(15)
        now = state(srv)
        good = now['/daemon'] != 503 and now['online'] == 1
        if not good:
            log(name, 'NOT UP', json.dumps(now), srv.get('/version')[1][:2500])
            late = wait('it to come up late', lambda: state(srv)['online'] == 1, 15 if lost else 60, 1)
            log(name, 'late:', bool(late), json.dumps(state(srv)), srv.get('/version')[1][:2500])
        result(name, good, json.dumps(now))
    except Exception as e:
        good = False
        result(name, None, repr(e)[:300])
    finally:
        srv.stop()
        if not good:
            for f in sorted((srv.state / 'logs').glob('*.ndjson')):
                to = OUT / 'logs-start' / name.replace(' ', '-')
                to.mkdir(parents=True, exist_ok=True)
                (to / f.name).write_text(SECRET.sub(r'\1***', f.read_text(errors='replace'))[-300_000:])
        shutil.rmtree(srv.root, ignore_errors=True)


def main(where, rounds, beside='0'):
    if where == 'mac':
        import mac
        where = mac.headless(mac.NEW)
    base = pathlib.Path(tempfile.mkdtemp(prefix='start-'))
    try:
        for n in range(*((-1, 0) if rounds == 'lost' else (0, int(rounds) if int(beside) else 0))):
            batch = [threading.Thread(target=quiet, args=(n, side, where, base)) for side in range(int(beside))]
            for t in batch:
                t.start()
            for t in batch:
                t.join()
        for n in range(0 if int(beside) else int(rounds)):
            for kind in KINDS:
                one(kind, n, where, base)
    finally:
        shutil.rmtree(base, ignore_errors=True)


if __name__ == '__main__':
    main(*sys.argv[1:4])
