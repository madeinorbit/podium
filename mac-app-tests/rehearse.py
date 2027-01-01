"""Linux rehearsal: the same server, data and page steps with a plain Chromium, no Mac app."""
import glob, subprocess, sys
from rig import *
from seed import *

headless, root = sys.argv[1], pathlib.Path(sys.argv[2])
ev = Evidence()
srv = Server(headless, root, 40796, 'rehearse', extra_env=fake_agent(root, 'rehearse', ev.url))
browser = None
try:
    assert srv.start(), 'server did not start'
    srv.protect()
    made = seed(srv, ev.url)
    log('made', made)
    px = Proxy(srv.port)
    exe = sorted(glob.glob(os.path.expanduser('~/.cache/ms-playwright/chromium_headless_shell-*/*/*headless*shell*')))[-1]
    env = dict(os.environ, LD_LIBRARY_PATH=os.path.expanduser('~/.cache/podium-chromium-deps/root/usr/lib/x86_64-linux-gnu'))
    browser = subprocess.Popen([exe, '--no-sandbox', '--window-size=1200,800', '--remote-debugging-port=0', f'--user-data-dir={root}/chrome', px.origin],
                               env=env, stdout=open(OUT / 'chrome.log', 'wb'), stderr=subprocess.STDOUT)
    log('page', px.run('return { t: document.title, c: controls(), h: location.href }', 40))
    import scenarios_page as sp
    sp.rehearse(px, srv, made, ev)
finally:
    if browser:
        browser.kill()
    log('stopping')
    srv.stop()
    subprocess.run(['pkill', '-f', str(srv.state)], check=False)
