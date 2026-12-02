// Bounded, file-only acceptance probe. See docs/mobile-native-bundle-validation.md.
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const path = require('node:path')

const projectRoot = path.resolve(__dirname, '..')
const expoPackage = require.resolve('expo/package.json')
const expoRequire = createRequire(expoPackage)
const cliPackage = expoRequire.resolve('@expo/cli/package.json')
const cliRequire = createRequire(cliPackage)
const metroRequire = createRequire(cliRequire.resolve('@expo/metro/package.json'))
const versions = {
  expo: require(expoPackage).version,
  cli: require(cliPackage).version,
  metro: metroRequire('metro/package.json').version,
  node: process.version,
}
// EXPO_OVERRIDE_METRO_CONFIG is internal and unstable. Recheck the contract on upgrades.
assert.equal(versions.expo, '57.0.28', 'Reverify this probe for the installed Expo version')
assert.equal(versions.cli, '57.0.29', 'Reverify this probe for the installed Expo CLI version')
assert.equal(versions.metro, '0.84.5', 'Reverify this probe for the installed Metro version')
assert.equal(
  process.argv.length,
  3,
  'Usage: node apps/mobile/scripts/probe-metro-overlay.cjs <new-output-directory>',
)
const output = path.resolve(process.argv[2])
assert(!fs.existsSync(output), 'Use a new output directory; existing evidence is never overwritten')
fs.mkdirSync(output, { recursive: true })
const scratch = fs.mkdtempSync(path.join(projectRoot, 'podium-overlay-probe-'))
const source = "exports.value = 'podium-original'\n"
const replacement = "exports.value = 'podium-overlay'\n"
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const configPath = path.join(output, 'metro.config.cjs')
const baseConfig = path.join(projectRoot, 'metro.config.js')
const baseConfigHash = sha256(fs.readFileSync(baseConfig))

try {
  fs.writeFileSync(
    path.join(scratch, 'entry.js'),
    "globalThis.__PODIUM_OVERLAY_PROBE__ = require('./original').value\n",
  )
  fs.writeFileSync(path.join(scratch, 'original.js'), source)
  fs.writeFileSync(path.join(scratch, 'replacement.js'), replacement)
  fs.writeFileSync(
    configPath,
    `
const fs = require('node:fs')
const path = require('node:path')
const config = require(path.join(process.env.PODIUM_PROBE_PROJECT, 'metro.config.js'))
const original = fs.realpathSync(path.join(process.env.PODIUM_PROBE_SOURCE, 'original.js'))
const base = config.resolver.resolveRequest
config.resolver.resolveRequest = (context, name, platform) => {
  const resolved = (base ?? context.resolveRequest)(context, name, platform)
  if (resolved?.type !== 'sourceFile' || !resolved.filePath.endsWith('/original.js')) return resolved
  // Metro also returns NUL-prefixed virtual modules. Only realpath the target suffix.
  if (fs.realpathSync(resolved.filePath) !== original) return resolved
  return { type: 'sourceFile', filePath: path.join(process.env.PODIUM_PROBE_SOURCE, 'replacement.js') }
}
fs.writeFileSync(process.env.PODIUM_PROBE_LOADED, 'loaded\\n')
module.exports = config
`,
  )

  const receipt = { versions, contract: {}, variants: {}, changedModules: [] }
  for (const file of [
    'export/embed/resolveOptions.js',
    'export/embed/exportEmbedAsync.js',
    'start/server/metro/instantiateMetro.js',
    'utils/env.js',
  ]) {
    receipt.contract[file] = sha256(
      fs.readFileSync(path.join(path.dirname(cliPackage), 'build/src', file)),
    )
  }
  const maps = {}
  for (const variant of ['normal', 'config-flag', 'environment']) {
    console.log(`Exporting ${variant} (one worker, 90 second timeout)`)
    const dir = path.join(output, variant)
    fs.mkdirSync(dir)
    fs.mkdirSync(path.join(dir, 'tmp'))
    const env = {
      ...process.env,
      CI: '1',
      NODE_ENV: 'production',
      EXPO_NO_TELEMETRY: '1',
      TMPDIR: path.join(dir, 'tmp'),
      TMP: path.join(dir, 'tmp'),
      TEMP: path.join(dir, 'tmp'),
      PODIUM_PROBE_PROJECT: projectRoot,
      PODIUM_PROBE_SOURCE: scratch,
      PODIUM_PROBE_LOADED: path.join(dir, 'config-loaded.txt'),
    }
    delete env.EXPO_OVERRIDE_METRO_CONFIG
    if (variant === 'environment') env.EXPO_OVERRIDE_METRO_CONFIG = configPath
    const args = [
      path.join(path.dirname(expoPackage), 'bin/cli'),
      'export:embed',
      '--entry-file',
      path.join(scratch, 'entry.js'),
      '--platform',
      'ios',
      '--dev',
      'false',
      '--minify',
      'false',
      '--max-workers',
      '1',
      '--bundle-output',
      path.join(dir, 'main.jsbundle'),
      '--sourcemap-output',
      path.join(dir, 'main.jsbundle.map'),
      ...(variant === 'normal' ? [] : ['--config', configPath]),
    ]
    const result = spawnSync(process.execPath, args, {
      cwd: projectRoot,
      env,
      encoding: 'utf8',
      timeout: 90_000,
      maxBuffer: 8 * 1024 * 1024,
    })
    fs.writeFileSync(path.join(dir, 'export.log'), `${result.stdout ?? ''}${result.stderr ?? ''}`)
    assert(!result.error, `${variant}: ${result.error?.message}; see export.log`)
    assert.equal(result.status, 0, `${variant}: export failed; see export.log`)
    const map = JSON.parse(fs.readFileSync(path.join(dir, 'main.jsbundle.map'), 'utf8'))
    assert(
      Array.isArray(map.sources) && Array.isArray(map.sourcesContent),
      'Expected a flat source map with source contents',
    )
    assert.equal(map.sources.length, map.sourcesContent.length)
    assert(
      map.sourcesContent.every((content) => typeof content === 'string'),
      'Missing source contents',
    )
    const selected = variant === 'environment' ? 'replacement.js' : 'original.js'
    const suffix = `/${path.basename(scratch)}/${selected}`
    const matches = map.sources
      .map((file, i) => [file.replaceAll('\\', '/'), map.sourcesContent[i]])
      .filter(
        ([file]) =>
          file.includes(`/${path.basename(scratch)}/`) &&
          /\/(original|replacement)\.js$/.test(file),
      )
    assert.equal(matches.length, 1, `${variant}: expected exactly one probe module`)
    assert(matches[0][0].endsWith(suffix), `${variant}: wrong source selected`)
    assert.equal(matches[0][1], variant === 'environment' ? replacement : source)
    const loaded = fs.existsSync(env.PODIUM_PROBE_LOADED)
    assert.equal(loaded, variant === 'environment', `${variant}: unexpected configuration load`)
    const contents = new Map(
      map.sources.map((file, i) => {
        const name = file.replaceAll('\\', '/')
        return [name.endsWith(suffix) ? '/<probe>/original.js' : name, map.sourcesContent[i]]
      }),
    )
    assert.equal(contents.size, map.sources.length, 'Duplicate canonical source names')
    maps[variant] = contents
    receipt.variants[variant] = {
      configLoaded: loaded,
      selectedModule: selected,
      sourceCount: contents.size,
      selectedSourceSHA256: sha256(matches[0][1]),
      bundleSHA256: sha256(fs.readFileSync(path.join(dir, 'main.jsbundle'))),
      mapSHA256: sha256(fs.readFileSync(path.join(dir, 'main.jsbundle.map'))),
    }
  }
  const changed = (a, b) =>
    [...new Set([...a.keys(), ...b.keys()])]
      .filter((file) => !a.has(file) || !b.has(file) || a.get(file) !== b.get(file))
      .sort()
  assert.deepEqual(
    changed(maps.normal, maps['config-flag']),
    [],
    '--config changed the default bundle; reverify the pinned contract',
  )
  receipt.changedModules = changed(maps.normal, maps.environment)
  assert.deepEqual(receipt.changedModules, ['/<probe>/original.js'])
  assert.equal(sha256(fs.readFileSync(baseConfig)), baseConfigHash, 'Base Metro config changed')
  receipt.normalConfigUnchanged = true
  fs.writeFileSync(path.join(output, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`)
  console.log(JSON.stringify(receipt, null, 2))
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}
