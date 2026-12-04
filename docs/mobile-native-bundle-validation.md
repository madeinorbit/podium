# Native acceptance bundle validation

Select the acceptance Metro configuration in the **export process environment**, then verify
the exported source map before using the JavaScript in a native candidate. A successful export
does not prove that the intended source was bundled.

This procedure applies to temporary acceptance overlays, including A/B comparisons. Ordinary
Expo and Xcode builds continue using the checked-in `apps/mobile/metro.config.js`.

## The pinned Expo contract

The lockfile resolves Expo **57.0.28**, `@expo/cli` **57.0.29**, and Metro **0.84.5**. On this
CLI's `export:embed` path:

- `build/src/export/embed/resolveOptions.js` parses `--config` into `options.config`.
- `build/src/export/embed/exportEmbedAsync.js`, in
  `createMetroServerAndBundleRequestAsync`, forwards `resetCache` and `maxWorkers` to
  `loadMetroConfigAsync`, but does not forward that configuration path.
- `build/src/start/server/metro/instantiateMetro.js` passes
  `env.EXPO_OVERRIDE_METRO_CONFIG` to `loadUserConfig` as `overrideConfigPath`.
- `build/src/utils/env.js` reads the override from the original process environment, before
  dotenv loading. Set it in the invoking shell; a project `.env` entry is insufficient.

These are installed files **inside `@expo/cli`**, not stable public APIs. Expo explicitly marks
the environment override internal and unstable. The recipe is verified against the versions
above, not against an unversioned CLI or future Expo release. After a lockfile upgrade, inspect
these call sites and rerun the probe below before reusing the workaround. Do not patch
`node_modules` or change the production Metro configuration to make an acceptance overlay work.

## Export with the intended configuration

Use the checkout's installed CLI after selecting Bun from `mise.toml` and running
`bun run setup:worktree`. Carry any install-time `BUN_INSTALL_CACHE_DIR` setting into this
process as well as native build processes. For a custom cache, select one physical absolute
path with `pwd -P` before installation and preserve that value through export; see
[custom Bun install caches](toolchain.md#custom-bun-install-caches). Keep paths local to the
build environment.

From `apps/mobile`, with a new output directory and an absolute overlay path:

```sh
overlay=/absolute/path/to/acceptance.metro.cjs
out=/absolute/path/to/new-export
test ! -e "$out"
mkdir -p "$out/tmp"
CI=1 NODE_ENV=production EXPO_NO_TELEMETRY=1 TMPDIR="$out/tmp" \
  EXPO_OVERRIDE_METRO_CONFIG="$overlay" \
  node node_modules/expo/bin/cli export:embed \
    --entry-file node_modules/expo-router/entry.js \
    --platform ios --dev false --minify false --max-workers 1 \
    --bundle-output "$out/main.jsbundle" \
    --sourcemap-output "$out/main.jsbundle.map" \
    --assets-dest "$out/assets"
```

`--config "$overlay"` alone does not select the overlay on the pinned path. The environment
assignment above is scoped to one command, so the next ordinary build uses its usual config.
Keep Metro's temporary cache private to this export; do not clear shared caches.

An overlay should load the checked-in Metro config and chain its existing `resolveRequest`.
Match only the intended module, preserve every other resolution, and do not call `realpath`
on every `sourceFile` result: Metro can return NUL-prefixed virtual modules such as
`polyfill:assets-registry`. Filter by the intended source suffix before comparing real paths.
The [bounded probe](../apps/mobile/scripts/probe-metro-overlay.cjs) contains a small example.

## Check the bundled source

Request `--sourcemap-output` in the same export invocation as `--bundle-output`. Check
`sources` **and** `sourcesContent`, rather than searching minified output or trusting an export
exit code, config-load message, app label, filename, or commit alone.

For an A/B pair made in the same checkout, the following guard expects one deliberately renamed
baseline module and the normal candidate module. Set the two expected source files to the
exact bytes selected for the comparison, and name the export directories `baseline` and
`candidate` under `pair`. The baseline and candidate filenames must be distinct. Only that
module's source-map name is normalized; every other entry and its contents must match.

```sh
pair=/absolute/path/to/pair
baseline_source=/absolute/path/to/WorkSurface.acceptance-baseline.tsx
candidate_source="$PWD/src/screens/WorkSurface.ios.tsx"
python3 - "$pair" "$baseline_source" "$candidate_source" <<'PY'
import hashlib
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
expected = dict(zip(('baseline', 'candidate'), map(Path, sys.argv[2:])))
assert expected['baseline'].name != expected['candidate'].name
names = {p.name for p in expected.values()}
maps, receipt = {}, {}
for variant, file in expected.items():
    bundle = root / variant / 'main.jsbundle'
    map_file = root / variant / 'main.jsbundle.map'
    data = json.loads(map_file.read_text())
    sources, contents = data['sources'], data['sourcesContent']
    assert len(sources) == len(contents)
    assert all(isinstance(c, str) for c in contents), 'Missing source contents'
    entries = [(s.replace('\\', '/'), c) for s, c in zip(sources, contents)]
    selected = [(s, c) for s, c in entries if s.rsplit('/', 1)[-1] in names]
    assert len(selected) == 1, (variant, [s for s, _ in selected])
    source, content = selected[0]
    assert source.rsplit('/', 1)[-1] == file.name, (variant, source)
    assert content == file.read_bytes().decode('utf-8'), (variant, 'Wrong source contents')
    canonical = {('<acceptance-target>' if s == source else s): c for s, c in entries}
    assert len(canonical) == len(entries), 'Duplicate source names'
    maps[variant] = canonical
    receipt[variant] = {
        'selectedModule': source,
        'sourceCount': len(entries),
        'sourceSHA256': hashlib.sha256(content.encode()).hexdigest(),
        'bundleSHA256': hashlib.sha256(bundle.read_bytes()).hexdigest(),
        'mapSHA256': hashlib.sha256(map_file.read_bytes()).hexdigest(),
    }
a, b = maps['baseline'], maps['candidate']
changed = sorted(s for s in a.keys() | b.keys() if s not in a or s not in b or a[s] != b[s])
assert changed == ['<acceptance-target>'], changed
receipt['changedModules'] = changed
(root / 'source-proof.json').write_text(json.dumps(receipt, indent=2) + '\n')
print(json.dumps(receipt, indent=2))
PY
```

Fail the handoff if the target is missing, duplicated, unchanged when a change is expected,
has unexpected contents, or another module differs. For a common overlay in both variants,
also verify its exact contents in both maps. Explicitly extend the guard for an intentional
multi-module comparison; do not broadly strip path differences or accept every changed module.

Record the checkout commit and any source diff, tool versions, overlay, command/environment,
expected source hashes, bundle/map hashes, and the complete comparison result in private issue
artifacts. A source map proves the JavaScript export's contents; it does not prove which app
was installed or that native interaction passed. If producing an app copy, bind the verified
JavaScript to its Hermes compilation and signed app hashes. Preserve the original app and
record that its bundle, executable and native metadata remain unchanged.

POD-7648's verified pair compared all **3,412** source-map entries; after normalizing the single
baseline filename, only `WorkSurface.ios.tsx` differed. Its issue artifacts hold the pair's
source provenance and original-app checksum receipt. Those results describe that pair, not a
future build.

## Reproduce without a native build

From the checkout root, after dependency setup, use a new output directory:

```sh
node apps/mobile/scripts/probe-metro-overlay.cjs /absolute/path/to/new-probe-output
```

The script refuses a different Expo/CLI version. It creates a tiny entry and two source modules
in a task-owned temporary mobile directory, then runs three sequential iOS JavaScript exports
with one worker and a 90-second timeout each. Each subprocess has a private temporary cache.
It does not run Xcode, install an app, drive a simulator, or change a live server.

| Export | Expected selected source | Overlay loaded |
| --- | --- | --- |
| Ordinary config | Original module | No |
| `--config` only | Original module | No |
| `EXPO_OVERRIDE_METRO_CONFIG` plus `--config` | Replacement module | Yes |

It checks exact source contents, compares **all** source-map entries, confirms that only the
target differs, and checks that the checked-in config is unchanged. `receipt.json` records
versions, hashes of the pinned CLI contract files, selected modules, source counts and bundle
hashes. Each export retains its log, bundle and source map for review. The temporary source
directory is removed on success or failure.

Attach the script, receipt and relevant logs/maps before deleting disposable probe exports.
Remove task-owned benchmark copies, package archives and Xcode intermediates once their
processes are idle; retain a verified app only while the native handoff still needs it.
Preserve source, commits, dependency trees, shared caches and other sessions' files. Record
what was removed and what was retained in the handoff.
