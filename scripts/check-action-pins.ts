import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Parse YAML so quoted keys, flow mappings and reusable workflows cannot bypass the check. */
export function unpinnedActions(source: string): string[] {
  const errors: string[] = []
  function visit(value: unknown): void {
    if (!value || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      if (key === 'uses') {
        const local =
          typeof child === 'string' &&
          /^\.\/[A-Za-z0-9_./-]+$/.test(child) &&
          !child.split('/').includes('..')
        const remote =
          typeof child === 'string' &&
          (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_./-]+)?@[a-fA-F0-9]{40}$/.test(
            child,
          ) ||
            /^docker:\/\/[^\s@]+@sha256:[a-fA-F0-9]{64}$/.test(child))
        if (!local && !remote) errors.push(String(child))
      } else {
        visit(child)
      }
    }
  }
  visit(Bun.YAML.parse(source))
  return errors
}

export function checkActionPins(root = '.'): string[] {
  const errors: string[] = []
  let workflows = 0
  function scan(directory: string, actions: boolean): void {
    if (!existsSync(directory)) return
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) scan(path, actions)
      else if (actions ? /^action\.ya?ml$/.test(entry.name) : /\.ya?ml$/.test(entry.name)) {
        if (!actions) workflows++
        for (const action of unpinnedActions(readFileSync(path, 'utf8'))) {
          errors.push(`${path}: unpinned uses: ${action}`)
        }
      }
    }
  }
  scan(join(root, '.github/workflows'), false)
  scan(join(root, '.github/actions'), true)
  if (!workflows) errors.push('No workflows found')
  return errors
}

if (import.meta.main) {
  try {
    const errors = checkActionPins(process.argv[2])
    if (errors.length) {
      console.error(errors.join('\n'))
      process.exitCode = 1
    } else
      console.log('All external GitHub Actions are pinned to full commit SHAs or image digests')
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
