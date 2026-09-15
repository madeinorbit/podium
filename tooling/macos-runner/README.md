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
which hangs a non-interactive agent on a login URL it cannot open.

Adding an `accept` rule alongside it does NOT help, and reordering does not
either. Tailscale SSH is **most-restrictive-wins, not first-match**: "if both a
check and an accept rule exist for a given connection, the check rule applies."
Since `autogroup:nonroot` covers `admin`, the default rule keeps matching and
keeps winning.

The fix is to move the runner out of the check rule's scope. Tag it: a tagged
node has no user owner, so it is no longer in `autogroup:self` and the default
rule cannot match it.

```jsonc
"tagOwners": {
  "tag:macos-runner": ["autogroup:admin"],
},
"ssh": [
  { "action": "accept", "src": ["autogroup:member"],
    "dst": ["tag:macos-runner"], "users": ["admin"] },
  // default rule, left untouched -- it no longer matches the tagged runner
  { "action": "check", "src": ["autogroup:member"],
    "dst": ["autogroup:self"], "users": ["autogroup:nonroot", "root"] },
],
```

Then apply the tag to the runner in the admin console (Machines -> the device ->
... -> Edit ACL tags), which needs no re-authentication. Do not tag the machines
that *drive* the runner: tagging transfers ownership from the user to the tag,
and applying that to hosts you already reach can revoke your own access.

Verify from a driving machine that has never authenticated, not from one that
has. Check mode caches its result for ~12h, so a machine that passed a browser
check earlier will keep succeeding and will falsely look like proof the accept
rule works.

**Node-key expiry.** An untagged node key expires (180 days by default) and the
runner silently drops off the tailnet. Disable expiry for the runner in the
admin console: Machines -> the device -> ... -> Disable key expiry.

**Node naming.** Logging out leaves the old device record holding its name, so
the next login lands as `<name>-1`, and the suffix is sticky — `tailscale set
--hostname` will not reclaim the base name on its own. Delete the stale device
in the admin console, then rename the live one there (Machines -> ... -> Edit
machine name).

### Host keys on the machines that drive the runner

`ssh -o BatchMode=yes` refuses *all* prompts, including "accept this unknown
host key?", so the first-ever connection from a driving machine fails with
`Host key verification failed` before authentication is attempted. This looks
like an ACL problem and is not one. Once per driving machine:

```sh
ssh -o StrictHostKeyChecking=accept-new admin@<runner-name> true
```

or, for anything automated, in that machine's `~/.ssh/config`:

```
Host <runner-name> <runner-name>.<tailnet>.ts.net
    User admin
    StrictHostKeyChecking accept-new
```

Restoring from a golden clone preserves the host keys, since it is the same
disk. A fresh `packer build` generates new ones, and `accept-new` does not
accept a *changed* key — clear the old entry first with
`ssh-keygen -R <runner-name>` on each driving machine.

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
- **Maestro's XCUITest driver can wedge between runs.** The symptom is
  `java.net.ConnectException: Failed to connect to /127.0.0.1:<port>` and a
  flow that stalls on its first command, which reads like a network or SSH
  problem and is neither. Recover by resetting the simulator:

  ```sh
  pkill -f maestro; pkill -f XCTestRunner
  xcrun simctl shutdown "<simulator>"; xcrun simctl boot "<simulator>"
  xcrun simctl bootstatus "<simulator>" -b
  ```

  Worth doing unconditionally at the start of a CI run rather than diagnosing
  it each time.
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
