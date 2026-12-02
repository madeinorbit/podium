# Selecting the project toolchain

`mise.toml` selects the exact Bun version used to install, test and build this checkout.
`package.json#packageManager` mirrors that version for package tooling; `engines.bun`
is the supported compatibility range. Neither package field changes the executable on PATH.

Install [mise](https://mise.jdx.dev/installing-mise.html) 2026.9.11 or newer (the
minimum is declared in `mise.toml`), then in the checkout:

```sh
mise trust
mise install bun
```

For linked worktrees, also trust `mise.toml` in the repository's **main checkout**
(the first entry in `git worktree list`). Current mise shares that trust with linked
worktrees, including the updater's disposable `/tmp/podium-dev-release-*/checkout`.
Trusting only an issue worktree does not establish that repository-wide trust.

```sh
mise trust /path/to/main-checkout/mise.toml
```

Older mise versions, including 2026.5.3, reject each updater snapshot as untrusted.
Upgrade mise before enabling its shims; do not solve this by trusting all of `/tmp`.
For a standalone mise installation, `mise self-update --yes --no-plugins 2026.9.11`
updates the manager without changing installed plugins. Package-managed installations
should update through their package manager.

For interactive Bash, keep `eval "$(mise activate bash)"` at the end of `~/.bashrc`.
For login shells and applications launched from them, add this after other PATH changes
in `~/.profile` (or your existing `~/.bash_profile`, if present):

```sh
export PATH="$HOME/.local/share/mise/shims:$PATH"
```

The default shim directory must precede standalone Bun installations such as `~/.bun/bin`
and `~/.local/bin`. If using a custom `MISE_DATA_DIR`, use its `shims` directory instead.
Do not add a new `.bash_profile` that hides an existing `.profile`. Zsh users use
`~/.zprofile` for shims and `mise activate zsh` in `~/.zshrc`.

Continue to use ordinary commands:

```sh
bun --version
mise which bun
bun run setup:worktree
bun run test
```

Shell children inherit PATH. An IDE, scheduler or systemd service launched independently
needs its launcher environment configured too. Podium's generated Linux user units put
mise's default shim directory first, so agent and updater children resolve the version
for their working directory. Installing the updated unit affects subsequent service starts;
a running process retains its environment. Already running Bun processes retain their runtime.
Compiled Podium releases embed their build-time Bun runtime, independently of PATH.

CI uses `jdx/mise-action` to install Bun from the same `mise.toml`; subsequent commands remain
plain `bun`. Release jobs also install the other declared build tools. The platform experiment
workflow can explicitly override Bun to investigate compatibility with a different version.

The `release-toolchain` workflow installs the Apple signing tool from scratch on Linux
(x64 and arm64), macOS (Intel and Apple Silicon), and Windows x64, then checks it against
the release pin. It runs when its configuration changes on a pull request or main, and
can be dispatched before cutting an edge candidate. Check every matrix leg before the cut;
this check installs tools only and does not publish a release. The GitHub release archives
already contain `rcodesign`, so its mise entry needs only the release tag, without an
executable rename option. See [mise's GitHub backend](https://mise.jdx.dev/dev-tools/backends/github.html).

The root preinstall hook and validation admission reject an off-pin runtime with setup guidance.
`--ignore-scripts` deliberately skips preinstall; CI selects the pinned runtime before installing.
A guard reports a bypass; mise provides the correct executable.

To upgrade, change the Bun pin in `mise.toml` and the mirror in `package.json` together, run
`mise install bun`, and validate the candidate. Do not float the project on `latest`. A personal
`mise use -g bun@<version>` supplies a default outside pinned projects; it does not override a
checkout's pin. Install versions before using their shims; do not rely on automatic installation
or fallback to another Bun on PATH. See [mise's shim guidance](https://mise.jdx.dev/dev-tools/shims.html).

## Custom Bun install caches

When using `BUN_INSTALL_CACHE_DIR`, select one **physical absolute path** before dependency
setup and propagate that same value through Expo exports and native builds. Create the cache
directory first, then resolve any filesystem aliases with `pwd -P`. From the checkout root:

```sh
bun_cache_dir=/absolute/path/to/custom-bun-cache
mkdir -p "$bun_cache_dir"
export BUN_INSTALL_CACHE_DIR="$(cd "$bun_cache_dir" && pwd -P)"
bun run setup:worktree
# Keep this export in the shell that runs Expo and Xcode.
node apps/mobile/scripts/probe-metro-overlay.cjs /absolute/path/to/new-probe-output
```

The pinned Expo probe failed when the cache environment used an aliased absolute path while
dependencies resolved to its physical path: Metro could not compute a present dependency's
SHA-1 because it was outside the watched root. Passing the physical cache path completed the
exports without reinstalling. The recipe above establishes that canonical value before both
installation and export; it does not require clearing caches or changing the default cache.

An independently launched Xcode app or build process needs the same exported setting. Keep
the path in the local build environment, rather than committing a machine-specific location.
See [native bundle validation](mobile-native-bundle-validation.md) for the bounded probe and
the pinned Expo configuration contract.
