import { describe, expect, it } from 'vitest'
import {
  classifyFile,
  MURMUR_ACTIVITIES,
  MURMUR_OVERRIDE_MAX,
  type MurmurState,
  type MurmurTool,
  murmurLabelOverride,
  murmurOf,
  murmurPhrase,
  murmurStateOf,
  shellActivity,
  toolActivity,
} from './concertmaster-murmur'

const phraseOf = (tool: MurmurTool, state: MurmurState = 'working') => murmurOf(state, tool)?.phrase
const bash = (command: string) => phraseOf({ name: 'Bash', input: command })

describe('murmurOf: the agent states', () => {
  it('says nothing when idle', () => {
    expect(murmurOf('idle')).toBeNull()
    expect(murmurOf('idle', { name: 'Bash', input: 'bun test' })).toBeNull()
  })

  it.each([
    ['sending', 'Getting your message', 'live', 'talk'],
    ['waking', 'Waking up', 'live', 'wake'],
    ['working', 'Working on it', 'live', 'think'],
    ['thinking', 'Thinking it over', 'live', 'think'],
    ['compacting', 'Tidying up my notes', 'live', 'think'],
    ['awaiting-helpers', 'Waiting on my helpers', 'live', 'delegate'],
    ['needs-answer', 'Waiting for your answer', 'waiting', 'wait'],
    ['needs-approval', 'Waiting for your go-ahead', 'waiting', 'wait'],
    ['needs-you', 'Waiting for you', 'waiting', 'wait'],
    ['hibernated', 'Resting until you write', 'resting', 'rest'],
    ['offline', 'Out of reach for now', 'resting', 'rest'],
    ['error', 'Stuck on an error', 'stopped', 'stop'],
    ['interrupted', 'Stopped, as you asked', 'stopped', 'stop'],
  ] as const)('%s reads "%s"', (state, phrase, tone, gesture) => {
    expect(murmurOf(state)).toEqual({ phrase, activity: state, tone, gesture })
  })

  it('lets a call refine only the computing states', () => {
    const tool = { name: 'Read', paths: ['/repo/src/app.ts'] }
    expect(murmurOf('working', tool)?.phrase).toBe('Reading the code')
    expect(murmurOf('thinking', tool)?.phrase).toBe('Reading the code')
    expect(murmurOf('needs-answer', tool)?.phrase).toBe('Waiting for your answer')
    expect(murmurOf('compacting', tool)?.phrase).toBe('Tidying up my notes')
    expect(murmurOf('sending', tool)?.phrase).toBe('Getting your message')
  })
})

describe('murmurOf: file tools', () => {
  it.each([
    [{ name: 'Read', paths: ['/repo/src/ChatView.tsx'] }, 'Reading the code'],
    [{ name: 'Read', paths: ['/repo/src/chat.test.ts'] }, 'Reading the tests'],
    [{ name: 'Read', paths: ['/repo/tests/fixtures/a.py'] }, 'Reading the tests'],
    [{ name: 'Read', paths: ['/repo/README.md'] }, 'Reading the notes'],
    [{ name: 'Read', paths: ['/repo/package.json'] }, 'Checking the settings'],
    [{ name: 'Read', paths: ['/repo/.env.local'] }, 'Checking the settings'],
    [{ name: 'Read', paths: ['/var/log/app/server.log'] }, 'Reading the logs'],
    [{ name: 'Read', paths: ['/tmp/shot.png'] }, 'Looking at an image'],
    [{ name: 'Read', paths: ['/repo/export.csv'] }, 'Looking over the data'],
    [{ name: 'read_file', input: 'src/lib/util.rs' }, 'Reading the code'],
    [{ name: 'Edit', paths: ['/repo/src/a.ts'] }, 'Editing the code'],
    [{ name: 'MultiEdit', paths: ['/repo/src/a.spec.ts'] }, 'Updating the tests'],
    [{ name: 'Edit', paths: ['/repo/docs/guide.md'] }, 'Editing the notes'],
    [{ name: 'apply_patch' }, 'Editing the code'],
    [{ name: 'Write', paths: ['/repo/src/new.ts'] }, 'Writing new code'],
    [{ name: 'Write', paths: ['/repo/src/new.test.ts'] }, 'Writing tests'],
    [{ name: 'Write', paths: ['/repo/notes/plan.md'] }, 'Writing it up'],
    [{ name: 'Write', paths: ['/repo/tsconfig.json'] }, 'Adjusting the settings'],
    [{ name: 'NotebookEdit', paths: ['/repo/a.ipynb'] }, 'Editing a notebook'],
    [{ name: 'Grep', input: 'secretToken' }, 'Searching the code'],
    [{ name: 'Glob', input: '**/*.ts' }, 'Looking through the files'],
    [{ name: 'list_dir' }, 'Looking through the files'],
  ])('%j → %s', (tool, phrase) => {
    expect(phraseOf(tool)).toBe(phrase)
  })
})

describe('murmurOf: other tools', () => {
  it.each([
    [{ name: 'WebSearch', input: 'bun 1.4 release notes' }, 'Looking something up online'],
    [{ name: 'web_search' }, 'Looking something up online'],
    [{ name: 'WebFetch', input: 'https://example.com/private?token=abc' }, 'Reading a page online'],
    [{ name: 'Task', title: 'Audit the auth flow' }, 'Working with a helper'],
    [{ name: 'Agent' }, 'Working with a helper'],
    [{ name: 'spawn_agent' }, 'Briefing a helper'],
    [{ name: 'wait_agent' }, 'Waiting on a helper'],
    [{ name: 'TodoWrite' }, 'Planning the next steps'],
    [{ name: 'update_plan' }, 'Planning the next steps'],
    [{ name: 'ExitPlanMode' }, 'Laying out a plan'],
    [{ name: 'AskUserQuestion' }, 'Asking you something'],
    [{ name: 'Skill' }, 'Looking up how it is done'],
    [{ name: 'BashOutput' }, 'Watching a command run'],
    [{ name: 'mcp__computer-use__left_click' }, 'Using the desktop'],
    [{ name: 'mcp__playwright__browser_navigate' }, 'Using the browser'],
    [{ name: 'mcp__claude_ai_Gmail__search_threads' }, 'Going through email'],
    [{ name: 'mcp__claude_ai_Google_Calendar__list_events' }, 'Checking the calendar'],
    [{ name: 'mcp__plugin_posthog_posthog__query' }, 'Checking the dashboards'],
    [{ name: 'mcp__acme_internal__frobnicate' }, 'Using a connected app'],
    [{ name: 'functions.exec_command', input: 'cargo test -p core' }, 'Running the tests'],
    [{ name: 'SomethingNew' }, 'Using a tool'],
    [{}, 'Using a tool'],
  ])('%j → %s', (tool, phrase) => {
    expect(phraseOf(tool)).toBe(phrase)
  })

  it('classifies a command it was only described, without showing the description', () => {
    expect(phraseOf({ name: 'Bash', title: 'Run the unit tests for /home/me/x' })).toBe(
      'Running the tests',
    )
    expect(phraseOf({ name: 'Bash', title: 'Render /home/me/private/plan to PNG' })).toBe(
      'Running a command',
    )
  })
})

describe('shellActivity: commands', () => {
  it.each([
    // Tests.
    ['bun test', 'Running the tests'],
    ['bun run test', 'Running the tests'],
    ['bun run test:file -- packages/a.test.ts -t "x"', 'Running the tests'],
    ['cd /repo && bun run test 2>&1 | tail -40', 'Running the tests'],
    ['npm test', 'Running the tests'],
    ['pnpm vitest run src/a.test.ts', 'Running the tests'],
    ['npx vitest run', 'Running the tests'],
    ['bunx --bun vitest', 'Running the tests'],
    ['pytest -q tests/', 'Running the tests'],
    ['python -m pytest -x', 'Running the tests'],
    ['uv run pytest', 'Running the tests'],
    ['go test ./...', 'Running the tests'],
    ['cargo test -p podium-host', 'Running the tests'],
    ['CI=1 FOO=bar yarn test --watch=false', 'Running the tests'],
    ['timeout 600 bun run test', 'Running the tests'],
    ['make test', 'Running the tests'],
    ['remote-lane polaris 7527 run bun run test', 'Running the tests'],
    ['ssh build-box "cd /srv/app && npm test"', 'Running the tests'],
    ['npx playwright test e2e/', 'Running the tests'],
    // Checks, tidying, builds.
    ['bun run typecheck', 'Checking the code'],
    ['tsc --noEmit -p .', 'Checking the code'],
    ['bunx biome check --write src/a.ts', 'Checking the code'],
    ['bunx biome format --write src/a.ts', 'Tidying the code'],
    ['pnpm lint', 'Checking the code'],
    ['cargo clippy', 'Checking the code'],
    ['prettier --write .', 'Tidying the code'],
    ['bun run build', 'Building it'],
    ['cargo build --release', 'Building it'],
    ['make', 'Building it'],
    ['vite build', 'Building it'],
    ['docker build -t app .', 'Building it'],
    // Installs.
    ['bun install', 'Installing what it needs'],
    ['bun run setup:worktree', 'Installing what it needs'],
    ['npm i left-pad', 'Installing what it needs'],
    ['pip install -r requirements.txt', 'Installing what it needs'],
    ['python3 -m pip install requests', 'Installing what it needs'],
    ['sudo apt-get install -y ffmpeg', 'Installing what it needs'],
    ['brew install jq', 'Installing what it needs'],
    ['cargo add serde', 'Installing what it needs'],
    // Git.
    ['git status --short', 'Looking over the changes'],
    ['git -C /repo/.worktrees/x log --oneline -5', 'Looking over the changes'],
    ['git diff HEAD~1', 'Looking over the changes'],
    ['git add -A && git commit -m "Fix the thing"', 'Saving the work'],
    ['git push origin feature', 'Sharing the work'],
    ['git fetch --all', 'Catching up on the latest'],
    ['git switch -c feature', 'Switching branches'],
    ['git rebase main', 'Merging the changes'],
    ['git stash push -u -m wip', 'Setting changes aside'],
    ['git reset --hard origin/main', 'Undoing some changes'],
    ['git restore --staged a.ts', 'Staging the changes'],
    ['git clone https://example.com/repo.git', 'Fetching a project'],
    ['git config user.name', 'Working with the history'],
    ['gh pr view 12', 'Working on the pull request'],
    ['gh run watch', 'Checking the build server'],
    ['gh issue list', 'Checking the issue tracker'],
    // Podium.
    ['podium issue create --parent-id 7 --title "x"', 'Filing a task'],
    ['podium issue attach --subissue "x" --confirm-rehome', 'Filing a task'],
    ['podium issue show 7527 --json', 'Checking the task board'],
    ['podium issue deck 7211', 'Checking the task board'],
    ['podium issue update --id 7527 --stage review', 'Updating the task board'],
    ['podium issue state 7527 --set "x"', 'Updating the task board'],
    ['podium issue start 7600', 'Briefing a helper'],
    ['podium agent spawn --issue 7 --prompt "x"', 'Briefing a helper'],
    ['podium agent list', 'Checking on the team'],
    ['podium session title "x"', 'Checking on the team'],
    ['podium issue mail send 7211 --body "done"', 'Writing to a helper'],
    ['podium mail send --to POD-1 --body "x"', 'Writing to a helper'],
    ['podium mail inbox', 'Reading my mail'],
    ['podium concertmaster say "Merged."', 'Writing to you'],
    ['podium concertmaster ask --kind decision "Ship?"', 'Asking you something'],
    ['podium offer --message "x" --action "A::b"', 'Writing to you'],
    ['podium issue artifact 7527 --add /tmp/a.png --title x', 'Sharing what I made'],
    ['podium merge-lock acquire main --wait', 'Landing the work'],
    ['podium issue action --id 7 --kind merge', 'Landing the work'],
    ['podium lock acquire shots --wait', 'Waiting my turn'],
    ['podium desktop click 10 20', 'Using the desktop'],
    ['podium whoami', 'Coordinating the work'],
    // Reading, searching and moving files.
    ['cat src/a.ts', 'Reading the code'],
    ['sed -n 1,80p apps/web/DESIGN.md', 'Reading the code'],
    ['head -n 40 /var/log/syslog.log', 'Reading the logs'],
    ['tail -f server.log', 'Watching a command run'],
    ['jq .scripts package.json', 'Checking the settings'],
    ['grep -rn "TODO" src | head', 'Searching the code'],
    ['rg -n murmur packages', 'Searching the code'],
    ['find . -name "*.ts"', 'Looking through the files'],
    ['ls -la', 'Looking through the files'],
    ["sed -i 's/a/b/' src/a.ts", 'Editing the code'],
    ['mkdir -p out && cp a b', 'Moving files around'],
    ['rm -rf /tmp/scratch', 'Cleaning up files'],
    // The web, the app, the desk, the rest.
    ['curl -s https://example.com/api', 'Reading a page online'],
    ['curl -s http://localhost:5173/health', 'Trying the app'],
    ['bun run dev', 'Starting the app'],
    ['bun scripts/migrate.ts', 'Running a script'],
    ['python3 tools/render.py --out x', 'Running a script'],
    ['./scripts/release.sh', 'Running a script'],
    ['docker compose ps', 'Working with containers'],
    ['ssh polaris uptime', 'Working on another machine'],
    ['xdotool mousemove 10 10 click 1', 'Using the desktop'],
    ['screencapture -x /tmp/s.png', 'Taking a screenshot'],
    ['chromium --headless --screenshot=/tmp/s.png http://x', 'Taking a screenshot'],
    ['sleep 30', 'Waiting a moment'],
    ['echo hello', 'Running a command'],
    ['frobnicate --all', 'Running a command'],
  ])('%s → %s', (command, phrase) => {
    expect(bash(command)).toBe(phrase)
  })

  it('reads only the first line of a multi-line script', () => {
    expect(bash("cat > /tmp/x.sh <<'EOF'\nbun test\nEOF")).toBe('Reading the code')
  })

  it('is not split by operators inside quotes', () => {
    expect(bash('git commit -m "tests && build | done"')).toBe('Saving the work')
  })

  it('ranks the meaningful segment above the plumbing around it', () => {
    expect(shellActivity('cd /repo; bun run build 2>&1 | grep error | head -5')).toBe('shell.build')
    expect(shellActivity('ls && cat a.ts')).toBe('search.files')
    expect(shellActivity('bun run build 2>&1 &> /dev/null')).toBe('shell.build')
  })
})

describe('nothing raw reaches the phrase', () => {
  const secret = 'sk-live-ABCDEF0123456789'
  const nasty: MurmurTool[] = [
    { name: 'Bash', input: `curl -H "Authorization: Bearer ${secret}" https://api.example.com` },
    { name: 'Bash', input: `export TOKEN=${secret} && ./deploy.sh` },
    { name: 'Bash', input: `ssh root@10.0.0.7 'cat /etc/shadow'` },
    { name: 'Bash', title: `Upload ${secret} to /home/person/private` },
    {
      name: 'Read',
      paths: ['/home/person/.ssh/id_ed25519'],
      input: '/home/person/.ssh/id_ed25519',
    },
    { name: 'Write', paths: [`/home/person/${secret}.txt`] },
    { name: 'WebFetch', input: `https://example.com/?key=${secret}` },
    { name: `mcp__${secret}__tool` },
    { name: secret, input: secret, title: secret, paths: [secret] },
  ]
  const fixed = new Set(MURMUR_ACTIVITIES.map(murmurPhrase))

  it.each(nasty)('%j speaks only a fixed phrase', (tool) => {
    for (const state of ['working', 'thinking'] as const) {
      const murmur = murmurOf(state, tool)
      expect(murmur).not.toBeNull()
      expect(fixed.has(murmur!.phrase)).toBe(true)
      expect(murmur!.phrase).not.toContain(secret)
      expect(murmur!.phrase).not.toMatch(/[/\\@=]/)
    }
  })

  it('has short phrases without machine punctuation', () => {
    for (const phrase of fixed) {
      expect(phrase.length).toBeLessThanOrEqual(32)
      expect(phrase).toMatch(/^[A-Z][a-z ,'-]+$/i)
    }
  })
})

describe('the override hook', () => {
  it('replaces the phrase and keeps the fixed activity, tone and gesture', () => {
    const murmur = murmurOf(
      'working',
      { name: 'Bash', input: 'bun test' },
      { override: () => 'Checking the login flow still works' },
    )
    expect(murmur).toEqual({
      phrase: 'Checking the login flow still works',
      activity: 'shell.tests',
      tone: 'live',
      gesture: 'run',
    })
  })

  it('sees the state, the call and the chosen murmur', () => {
    const tool = { name: 'Read', paths: ['/repo/a.ts'] }
    const seen: unknown[] = []
    murmurOf('thinking', tool, {
      override: (context) => {
        seen.push(context)
        return undefined
      },
    })
    expect(seen).toEqual([
      {
        state: 'thinking',
        tool,
        murmur: {
          phrase: 'Reading the code',
          activity: 'read.code',
          tone: 'live',
          gesture: 'read',
        },
      },
    ])
  })

  it('keeps the fixed phrase when the override says nothing', () => {
    for (const result of [undefined, null, '', '   \n ']) {
      expect(murmurOf('thinking', undefined, { override: () => result })?.phrase).toBe(
        'Thinking it over',
      )
    }
  })

  it('cleans a label to one capped line', () => {
    const long = `Reading\n  the   ${'very '.repeat(20)}long label`
    const phrase = murmurOf('working', undefined, { override: () => long })!.phrase
    expect(phrase).not.toMatch(/\n|\s{2}/)
    expect(phrase.length).toBeLessThanOrEqual(MURMUR_OVERRIDE_MAX)
    expect(phrase.startsWith('Reading the very')).toBe(true)
    expect(phrase.endsWith('…')).toBe(true)
  })

  it('is not asked when there is nothing to say', () => {
    let asked = false
    expect(
      murmurOf('idle', undefined, {
        override: () => {
          asked = true
          return 'x'
        },
      }),
    ).toBeNull()
    expect(asked).toBe(false)
  })
})

describe("murmurLabelOverride: a labeller's label (POD-7528)", () => {
  const label = { callId: 'toolu_1', label: 'Checking why the login test fails' }
  const call = { id: 'toolu_1', name: 'Bash', input: 'bun test login.test.ts' }

  it('shows the label while its own call is in flight, keeping the activity and gesture', () => {
    const murmur = murmurOf('working', call, { override: murmurLabelOverride(label) })!
    expect(murmur.phrase).toBe('Checking why the login test fails')
    expect(murmur.activity).toBe('shell.tests')
    expect(murmur.gesture).toBe('run')
  })

  it('keeps the fixed phrase for another call, no call, or no label yet', () => {
    const other = murmurOf(
      'working',
      { ...call, id: 'toolu_2' },
      {
        override: murmurLabelOverride(label),
      },
    )
    expect(other?.phrase).toBe('Running the tests')
    expect(murmurOf('thinking', undefined, { override: murmurLabelOverride(label) })?.phrase).toBe(
      'Thinking it over',
    )
    expect(
      murmurOf('working', { ...call, id: undefined }, { override: murmurLabelOverride(label) })
        ?.phrase,
    ).toBe('Running the tests')
    expect(murmurLabelOverride(undefined)).toBeUndefined()
    expect(murmurLabelOverride(null)).toBeUndefined()
  })

  it('never shows a label in a waiting state, where no call is read', () => {
    expect(
      murmurOf('needs-answer', undefined, { override: murmurLabelOverride(label) })?.phrase,
    ).toBe('Waiting for your answer')
  })
})

describe('murmurStateOf', () => {
  const working = { label: 'Working…', tone: 'working' }

  it.each([
    [{ activity: null }, 'idle'],
    [{ activity: null, status: 'live' }, 'idle'],
    [{ activity: null, status: 'hibernated' }, 'hibernated'],
    [{ activity: { label: 'Sending', tone: 'idle', transient: 'just-sent' } }, 'sending'],
    [{ activity: { label: 'Waking the agent…', tone: 'working' } }, 'waking'],
    [{ activity: { label: 'Compacting…', tone: 'working' } }, 'compacting'],
    [{ activity: working }, 'working'],
    [{ activity: working, transcriptKnown: true }, 'thinking'],
    [{ activity: working, transcriptKnown: true, toolInFlight: true }, 'working'],
    [{ activity: working, transcriptKnown: true, awaitingHelpers: true }, 'awaiting-helpers'],
    [{ activity: { label: 'needs answer', tone: 'attention' } }, 'needs-answer'],
    [{ activity: { label: 'needs permission', tone: 'attention' } }, 'needs-approval'],
    [{ activity: { label: 'plan ready', tone: 'attention' } }, 'needs-approval'],
    [{ activity: { label: 'waiting on decision', tone: 'attention' } }, 'needs-you'],
    [{ activity: null, openAsks: 2 }, 'needs-you'],
    [{ activity: null, openAsks: 1, status: 'hibernated' }, 'needs-you'],
    [{ activity: { label: 'rate limited', tone: 'error' } }, 'error'],
    [{ activity: { label: 'interrupted', tone: 'idle' } }, 'interrupted'],
    [{ activity: { label: 'todos open', tone: 'idle' } }, 'idle'],
    [{ activity: working, offline: true }, 'offline'],
    [{ activity: null, status: 'hibernated', offline: true }, 'offline'],
  ] as const)('%j → %s', (facts, state) => {
    expect(murmurStateOf(facts)).toBe(state)
  })
})

describe('classifyFile', () => {
  it.each([
    [undefined, 'code'],
    ['', 'code'],
    ['src/contest.ts', 'code'],
    ['src/__tests__/a.ts', 'tests'],
    ['test_utils.py', 'tests'],
    ['a_test.go', 'tests'],
    ['Dockerfile', 'config'],
    ['.bashrc', 'config'],
    ['logs/today.txt', 'logs'],
    ['CHANGELOG', 'docs'],
    ['db/schema.sql', 'data'],
  ])('%s → %s', (path, fileClass) => {
    expect(classifyFile(path)).toBe(fileClass)
  })
})

describe('toolActivity', () => {
  it('names every activity it can return in the phrase table', () => {
    const tools: MurmurTool[] = [
      { name: 'Bash', input: 'bun test' },
      { name: 'Read', paths: ['a.png'] },
      { name: 'mcp__x__search' },
    ]
    for (const tool of tools) expect(MURMUR_ACTIVITIES).toContain(toolActivity(tool))
  })
})
