"""Test data of the Mac app tests: a repository, a task with links and files, a chat that
contains links, and a plain terminal whose program keeps counting."""
import json, os, pathlib, shutil, sys
from rig import *

HOOK_PORTS = {'macremote': 32859, 'rehearse': 40797, 'default': 45777}


def fake_agent(root, instance, evidence):
    """A `claude` on the server's PATH that answers every message with the same linked text."""
    root = pathlib.Path(root)
    (root / 'bin').mkdir(parents=True, exist_ok=True)
    (root / 'records').mkdir(exist_ok=True)
    (root / 'agent-home').mkdir(exist_ok=True)
    (root / 'records' / 'reply.md').write_text(
        f'Here are the links.\n\n- [web link]({evidence}/from-chat)\n- bare {evidence}/from-chat-bare\n'
        '- [mail](mailto:person@example.com)\n')
    fake = pathlib.Path(__file__).with_name('fake-claude.cjs').resolve()
    node = shutil.which('node')
    (root / 'bin' / 'claude').write_text(f'#!/bin/sh\nexec "{node}" "{fake}" "$@"\n')
    (root / 'bin' / 'claude').chmod(0o755)
    return {'PATH': f"{root / 'bin'}:{os.environ['PATH']}", 'PODIUM_TEST_DELIVERY_DIR': str(root / 'records'),
            'PODIUM_TEST_DELIVERY_HOOK_PORT': str(HOOK_PORTS[instance]),
            'PODIUM_TEST_DELIVERY_HOME': str(root / 'agent-home')}


def started(server, wanted):
    """The machine is online a little before it takes sessions."""
    for left in range(30, -1, -1):
        try:
            return server.rpc('sessions.create', wanted)
        except RuntimeError as e:
            if 'no machine is online' not in str(e) or not left:
                raise
            time.sleep(1)


def seed(server, evidence, chat=True, files=True):
    """Returns what was made: issue ref, session ids, file folder."""
    root = server.root
    repo = git_repo(root / 'repo')
    folder = make_files(root / 'files', evidence)
    made = {'files': str(folder), 'repo': str(repo)}
    machines = wait('the machine online', lambda: [m for m in server.rpc('machines.list', query=True) if m.get('online')], 60)
    log('machines', json.dumps(machines)[:300] if machines else None)
    data = server.rpc('issues.create', {'repoPath': str(repo), 'title': 'Mac app test task', 'startNow': False,
                                        'machineId': machines[0]['id'],
                                        'description': f'A [task link]({evidence}/from-task) and {evidence}/from-task-bare'})
    log('issue', data.get('id'), data.get('seq'))
    made['issue'], made['seq'] = data['id'], data['seq']
    for name in ('page.html', 'second.html', 'notes.md', 'picture.png', 'paper.pdf', 'bundle.zip') if files else ():
        code, out = server.cli('issue', 'artifact', str(data['seq']), '--add', str(folder / name), '--title', name)
        log('artifact', name, code, '' if code == 0 else out[:200])
    s = started(server, {'agentKind': 'shell', 'cwd': str(repo), 'issueId': data['id']})
    made['shell'] = s['sessionId']
    if chat:
        s = started(server, {'agentKind': 'claude-code', 'cwd': str(repo), 'issueId': data['id'],
                                           'initialPrompt': 'Send me the links'})
        made['chat'] = s['sessionId']
    return made
