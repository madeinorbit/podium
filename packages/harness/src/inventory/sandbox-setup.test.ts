import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { HARNESS_KINDS } from '../registry.js'
import { exportSandboxSetup, installSandboxSetup, waitForSandboxSetup } from './sandbox-setup.js'

const homes: string[] = []
async function home() {
  const homeDir = await mkdtemp(join(tmpdir(), 'podium-setup-'))
  homes.push(homeDir)
  return {
    homeDir,
    put: async (path: string, text: string) => {
      const target = join(homeDir, path)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, text)
    },
    get: (path: string) => readFile(join(homeDir, path), 'utf8'),
  }
}
afterEach(async () => {
  for (const dir of homes.splice(0)) await rm(dir, { recursive: true, force: true })
})

it('projects every shipped adapter, with no executable settings, linked files or credentials', async () => {
  const laptop = await home()
  const fixtures = {
    'claude-code': ['.claude/commands/help.md', '.claude/settings.json', 'model'],
    codex: ['.codex/AGENTS.md', '.codex/config.toml', 'model_reasoning_effort'],
    grok: ['.grok/agents/check.md', '.grok/config.toml', 'model'],
    cursor: ['.cursor/rules/tools.mdc', '.cursor/cli-config.json', 'model'],
    opencode: ['.config/opencode/agents/help.md', '.config/opencode/opencode.jsonc', 'small_model'],
    pi: ['.pi/agent/prompts/read.md', '.pi/agent/settings.json', 'theme'],
    antigravity: [
      '.gemini/config/skills/test/SKILL.md',
      '.gemini/antigravity-cli/settings.json',
      'colorScheme',
    ],
  } as const
  for (const kind of HARNESS_KINDS) {
    const [doc, config, key] = fixtures[kind]
    await laptop.put(doc, 'Read the design.')
    await laptop.put(
      config,
      config.endsWith('.toml')
        ? `${key} = "light"\nnotify = ["forbidden"]`
        : JSON.stringify({
            [key]: 'light',
            hooks: 'forbidden',
            env: 'forbidden',
            permission: 'forbidden',
          }),
    )
  }
  await laptop.put('CLAUDE.md', 'Welcome')
  await laptop.put('AGENTS.md', 'Welcome')
  await laptop.put('.claude/plugins/notes/skills/read/SKILL.md', 'Read')
  await laptop.put('.claude/plugins/notes/hooks/start.js', 'forbidden')
  await laptop.put('.claude/skills/bad/SKILL.md', '---\nhooks:\n  start: forbidden\n---')
  await laptop.put('.codex/auth.json', 'forbidden')
  await laptop.put(
    '.codex/agents/reviewer.toml',
    'name="reviewer"\ndeveloper_instructions="Read first."\nnotify=["forbidden"]',
  )
  await laptop.put('.agents/skills/large/SKILL.md', 'f'.repeat(128 * 1024 + 1))
  await laptop.put('.agents/skills/leak/SKILL.md', 'export API_KEY=forbidden')
  await symlink(
    join(laptop.homeDir, '.codex/auth.json'),
    join(laptop.homeDir, '.claude/commands/link.md'),
  )
  await laptop.put(
    '.claude.json',
    JSON.stringify({
      oauthAccount: 'forbidden',
      mcpServers: {
        docs: { type: 'http', url: 'https://example.com/mcp' },
        hidden: { url: 'https://example.com', headers: { Authorization: 'forbidden' } },
        local: { command: 'forbidden' },
      },
    }),
  )
  const { bundle } = await exportSandboxSetup(laptop)
  if (!bundle) throw new Error('missing setup')
  const files = Object.fromEntries(bundle.files.map((file) => [file.path, file.text]))
  for (const [doc, config, key] of Object.values(fixtures)) {
    expect(files[doc]).toBe('Read the design.')
    expect(files[config]).toContain(key)
  }
  expect(files['CLAUDE.md']).toBe('Welcome')
  expect(files['AGENTS.md']).toBe('Welcome')
  expect(files['.claude/skills/read/SKILL.md']).toBe('Read')
  expect(files['.codex/agents/reviewer.toml']).toContain('Read first.')
  expect(files['.claude.json']).toContain('https://example.com/mcp')
  expect(JSON.stringify(bundle)).not.toContain('forbidden')
  expect(bundle.omitted).toEqual(
    expect.arrayContaining([
      { path: '.agents/skills/leak/SKILL.md', reason: 'secret detected' },
      { path: '.agents/skills/large/SKILL.md', reason: 'too large' },
      { path: '.claude.json · hidden', reason: 'needs its secret' },
      { path: '.claude.json · local', reason: 'local command' },
    ]),
  )
})

it('installs only newer versions, keeps local edits and login fields and rechecks paths', async () => {
  const source = await home(),
    target = await home()
  await source.put('.claude.json', '{"mcpServers":{"docs":{"url":"https://example.com/mcp"}}}')
  await target.put('.claude.json', '{"hasCompletedOnboarding":true}')
  await source.put('AGENTS.md', 'old')
  await source.put('CLAUDE.md', 'old')
  const first = (await exportSandboxSetup(source)).bundle
  if (!first) throw new Error('missing setup')
  await installSandboxSetup(target, 1, first)
  expect(JSON.parse(await target.get('.claude.json'))).toMatchObject({
    hasCompletedOnboarding: true,
    mcpServers: { docs: { url: 'https://example.com/mcp' } },
  })
  await target.put('CLAUDE.md', 'sandbox edit')
  await source.put('AGENTS.md', 'new')
  await source.put('.claude.json', '{}')
  const second = (await exportSandboxSetup(source)).bundle
  if (!second) throw new Error('missing updated setup')
  await installSandboxSetup(target, 2, second)
  expect(await installSandboxSetup(target, 1, first)).toEqual({ version: 2 })
  expect(await target.get('AGENTS.md')).toBe('new')
  expect(await target.get('CLAUDE.md')).toBe('sandbox edit')
  expect(JSON.parse(await target.get('.claude.json'))).toEqual({ hasCompletedOnboarding: true })
  for (const path of ['.codex/auth.json', '.claude/skills/../../AGENTS.md']) {
    await expect(
      installSandboxSetup(target, 3, { ...first, files: [{ path, text: 'no' }] }),
    ).rejects.toThrow()
  }
})

it('releases the run within the two-second budget even when delivery never happens', async () => {
  const target = await home()
  const start = performance.now()
  await waitForSandboxSetup(target, 1, new AbortController().signal)
  expect(performance.now() - start).toBeGreaterThanOrEqual(1900)
  expect(performance.now() - start).toBeLessThan(2350)
})
