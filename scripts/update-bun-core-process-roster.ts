/** Keep the explicit Bun lane's Core-process file roster current without widening other lanes. */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const path = join(root, 'package.json')
const pkg = JSON.parse(readFileSync(path, 'utf8'))
const tokens: string[] = pkg.scripts['test:bun']
  .split(' ')
  .filter((token: string) => !token.endsWith('.test.ts') || existsSync(join(root, token)))
const files = readdirSync(join(root, 'apps/server/src'), { recursive: true })
  .map(String)
  .filter((name) => name.endsWith('.core-process.bun.test.ts'))
  .map((name) => `apps/server/src/${name.replaceAll('\\', '/')}`)
  .sort()
for (const file of files) {
  if (!tokens.includes(file)) tokens.splice(tokens.indexOf('--test-name-pattern'), 0, file)
}
pkg.scripts['test:bun'] = tokens.join(' ')
writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`)
console.log(`wrote Core-process roster (${files.length} files) in package.json`)
