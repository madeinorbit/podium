# macOS/iOS runner image

Builds a Tart VM on an Apple Silicon Mac that hosts Mac CI and agent-driven
iOS click-testing for machines that cannot run macOS themselves.

## What the image contains

| | |
|---|---|
| macOS | 26.6.2 (from `ghcr.io/cirruslabs/macos-tahoe-base`) |
| Xcode | 26.6 (build 17F113) |
| Simulator runtime | iOS 26.5 — the only one; no watchOS/tvOS/visionOS |
| Simulator | `Podium Agent`, iPhone 17 Pro — the only device |
| Tooling | Homebrew, git, node, bun, Temurin 17, Maestro, Tailscale |
| Resources | 6 CPU, 10 GB RAM, 150 GB disk |

## What it deliberately does NOT contain

No repo checkout, no VCS credentials, no SSH private keys, no Apple account, no
Tailscale login, no CI runner registration, no API keys, no DerivedData. Every
instance authenticates itself after first boot, so the image can be cloned
freely without carrying one machine's identity into another.

## Build

Requires `tart` and `packer` on the host.

```sh
packer init .
packer build .
```

### The Apple ID gate

`xcodes` downloads Xcode from Apple and needs an Apple ID with MFA. Two options:

1. **Interactive** (default) — the build pauses for Apple ID, password, and a
   2FA code. Over SSH the keychain cannot store the credential (it fails with
   `OSStatus -25308`, "User interaction is not allowed"), so nothing is
   persisted. The same limitation makes `xcodes`' final privileged step fail;
   `provision.sh` redoes that step itself, so the failure is expected and
   harmless.
2. **Unattended** — download the `.xip` once, keep it on the build host, and
   pass it in. No Apple login during the build at all:

   ```sh
   packer build -var 'xcode_xip=/path/to/Xcode_26.6.xip' .
   ```

   This is the better option if you rebuild often.

## First boot

```sh
tart run --no-graphics podium-apple-runner &
tart ip podium-apple-runner --wait 240
```

Stock credentials are `admin` / `admin` (from the cirruslabs base). `sudo` is
passwordless.

### Joining the tailnet

The image ships Tailscale installed but logged out. On each instance:

```sh
tailscale up --ssh --hostname=<instance-name>
```

`--ssh` means authorization happens by tailnet identity, so no SSH keys exist
anywhere — none in the VM, and nothing the VM could use to reach outward.

**ACL note — required for unattended use.** The default tailnet SSH rule is

```jsonc
{ "action": "check", "src": ["autogroup:member"],
  "dst": ["autogroup:self"], "users": ["autogroup:nonroot", "root"] }
```

`check` grants access but forces a periodic browser re-auth (12h by default),
which will hang a non-interactive agent. Grant `accept` for the machines that
drive the runner. Tag-based, in the tailnet policy file:

```jsonc
{
  "tagOwners": {
    "tag:macos-runner": ["autogroup:admin"],
    "tag:ci-agent":     ["autogroup:admin"]
  },
  "ssh": [
    { "action": "accept", "src": ["tag:ci-agent"],
      "dst": ["tag:macos-runner"], "users": ["admin"] },
    { "action": "check",  "src": ["autogroup:member"],
      "dst": ["autogroup:self"], "users": ["autogroup:nonroot", "root"] }
  ]
}
```

Then tag the nodes — the runner with `tag:macos-runner`, each driving machine
with `tag:ci-agent`. Add `tagOwners` to the policy *before* advertising a tag,
or the client rejects it:

```sh
tailscale up --ssh --advertise-tags=tag:macos-runner --hostname=<instance-name>
```

Tagging also disables node-key expiry, which matters: an untagged node key
expires (180 days by default) and the runner would silently drop off the
tailnet. If you would rather not use tags, the blunt equivalent for a
single-owner tailnet is to change the default rule's `action` to `accept` and
restrict `users` to `["admin"]`, then disable key expiry for the runner by hand
in the admin console.

**Node naming.** Logging out leaves the old device record in the tailnet holding
its name, so the next login lands as `<name>-1`. Delete the stale device in the
admin console first if you want the clean name back.

## Restoring after breaking an instance

Keep a pristine clone and restore from it — an APFS copy-on-write clone is
near-instant and initially costs no disk:

```sh
tart clone podium-apple-runner podium-apple-runner-golden   # snapshot
tart delete podium-apple-runner                             # after breaking it
tart clone podium-apple-runner-golden podium-apple-runner   # restore
```

Snapshot only from a **logged-out** state. Tailscale keeps its node key and a
cached netmap (your tailnet's peer list) under `/Library/Tailscale`; a clone
taken after login carries both. To re-seal an instance:

```sh
sudo tailscale logout
sudo launchctl bootout system/com.tailscale.tailscaled
sudo rm -rf /Library/Tailscale/profile-data /Library/Tailscale/files \
            /Library/Tailscale/tailscaled.state /Library/Tailscale/derpmap.cached.json
```

## Notes and gotchas

- **`MAESTRO_DRIVER_STARTUP_TIMEOUT=600000` is required.** Maestro's XCUITest
  driver exceeds its default startup timeout inside a VM and fails with a bare
  stack trace. Baked into `.zshrc`.
- **Maestro screenshot paths must be relative.** Absolute paths are rejected as
  resolving outside the run's output folder. Output lands in
  `~/.maestro/tests/<timestamp>/`.
- **`maestro mcp`** speaks JSON-RPC over stdio and exposes `list_devices`,
  `take_screenshot`, `run`, `inspect_screen`, `cheat_sheet`,
  `open_maestro_viewer` plus cloud equivalents.
- **Homebrew's `xcodes` formula cannot be used** — it builds from source and
  requires full Xcode's XCBuild, which is the thing being installed. The
  provisioner uses the upstream release binary instead.
- **The Packer tart plugin does not grow the APFS container.** It resizes the
  raw disk image only; `provision.sh` runs `diskutil apfs resizeContainer`.
- **No Recovery partition exists** in the published cirruslabs base, so
  `recovery_partition = "relocate"` is currently a no-op. It is kept as a guard.
- **First simulator boot takes several minutes** and Xcode auto-creates a full
  default device set, which the provisioner trims.
- **Disk:** the image settles around 55–60 GB. Building needs roughly 90 GB free,
  since the base OCI cache (~31 GB) coexists with the growing VM.
