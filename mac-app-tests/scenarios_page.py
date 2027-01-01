"""Steps inside Podium's own page, used by the rehearsal and by the Mac app."""
from rig import *


def look(px, label):
    v = px.run('return { h: location.href, t: document.title, c: controls() }')
    log(f'--- {label}: {v["h"]} "{v["t"]}"')
    for c in v['c']:
        log('      ', c)
    return v


def sign_in(px, password):
    """The sign-in form, filled by script."""
    seen = px.until('the sign-in form', "return !!document.querySelector('input[type=password]')", 30)
    if not seen:
        return False
    px.run("const i = document.querySelector('input[type=password]'); i.focus(); put(i, %s);" % json.dumps(password))
    px.run("(find(/^log in$|^sign in$|^continue$/i, 'button') || document.querySelector('form button')).click()")
    return bool(px.until('signed in', "return !document.querySelector('input[type=password]')", 30))


def rehearse(px, srv, made, ev):
    look(px, 'first page')
    log('signed in', sign_in(px, PASSWORD))
    log('sessions', json.dumps(srv.rpc('sessions.list', query=True))[:1500])
    import app_paths
    app_paths.check(px, srv, made)
