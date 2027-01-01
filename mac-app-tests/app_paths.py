"""Rehearsal only: every element the Mac run clicks must exist under the same name."""
from rig import *


def ids(o):
    if isinstance(o, dict):
        if o.get('artifactId') and o.get('path'):
            yield o
        for v in o.values():
            yield from ids(v)
    elif isinstance(o, list):
        for v in o:
            yield from ids(v)


def check(px, srv, made):
    try:
        issue = srv.rpc('issues.get', {'id': made['issue']}, query=True)
        log('issues.get keys', list(issue)[:60])
        arts = list(ids(issue))
    except Exception as e:
        log('issues.get', repr(e)[:400])
        arts = []
    log('artifacts', [(a.get('title'), a['path'], a['artifactId']) for a in arts])
    want = {
        'chat link': (f"/sessions/{made['chat']}", "return all('a[href]').map((e) => e.href)"),
        'task link': (f"/issues/{made['issue']}", "return all('a[href]').map((e) => e.href)"),
        'theme': ('/settings/appearance', "const e = document.querySelector('[aria-label=Theme]'); return e && [e.tagName, e.getAttribute('role'), e.outerHTML.slice(0, 700)]"),
        'notifications': ('/settings/notifications', "return [typeof Notification, norm(document.body.innerText).match(/On this computer.{0,400}/)?.[0]]"),
        'composer': (f"/sessions/{made['chat']}", "return all('textarea,[contenteditable=true]').map((e) => [e.tagName, name(e), rect(e)])"),
        'updates': ('/settings/updates', "return norm(document.body.innerText).slice(0, 900)"),
    }
    for a in arts:
        want['artifact ' + a['path']] = (f"/issues/{made['issue']}/artifacts/{a['artifactId']}", "return { h: location.href, d: !!find(/^Download$/), o: !!find(/^Open in browser$/), f: [...document.querySelectorAll('iframe')].map((e) => [e.src.slice(0, 160), e.getAttribute('sandbox')]) }")
    for k, (path, js) in want.items():
        px.run('setTimeout(() => location.assign(%s), 50)' % json.dumps(path))
        time.sleep(0.4)
        settled = "const v = await (async () => {" + js + "})(); return location.pathname === " + json.dumps(path) + " && controls().length > 5 && v ? { v } : null"
        t = time.time() - T0
        got = px.until(k, settled, 9)
        if not got:
            log('STUCK', k, 'loading screen:', px.run("return !!document.querySelector('.app-loading-ascii')"), 'unanswered:', px.unanswered(t - 1))
            log('requests:', '\n   '.join(px.recent(t - 1)[-40:]))
        log('CHECK', k, json.dumps((got or {}).get('v'))[:1500], '' if got else px.href)
