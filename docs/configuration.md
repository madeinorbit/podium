# Configuration

Everything Podium reads about *this deployment* — where it listens, what mode it
runs in, how it is reached, who updates it — resolves through one rule, in one
place: `packages/runtime/src/config.ts`.

## The rule

**env (`PODIUM_*`) → `config.json` → instance settings table → built-in default.**

One typed accessor per key, and nothing outside that accessor reads
`process.env.PODIUM_*` for a layered key. `resolveSetting(key)` is the single
implementation of the precedence; every accessor is a projection of it, and it
also reports **which layer answered**.

Three properties follow from that, and they are what the rest of this document
is about:

1. **Env is boot-time.** A process cannot see an environment change, so an
   env-set value is never "stale" and never "activation pending".
2. **A forced value locks its UI and refuses its mutation.** Not a silent no-op —
   a no-op reads as success and leaves the deployment somewhere else. The
   refusal is `PRECONDITION_FAILED` and it names the variable or file override to remove.
3. **Trust-widening security switches have no environment layer.** A stray variable must not widen trust.

The server supplies the existing `meta['settings']` row for instance choices:
`updateChannel`, `transcriptLake`, `connectEnabled`, `telemetryUsage`,
`telemetryCrash`, and file-only `authOpenMode`, `telemetryInstallId`, and `telemetrySince`. Environment and file overrides
both lock their Settings controls. Settings writes the database; operator and
installer flows own the file. Settings → Access shows the current address and offers Change…; it uses the setup command to update the deployment.

`LAYERED_SCOPES` inventories every layered key. Ports, agent home, mode and server/app
URLs are bootstrap. Feed, origin allowlists, auth mode/sign-in URL, update scope and
connect endpoint/probe keys are operator configuration. They do not read the table.
Member preferences continue to use the separate personal preferences store.

A one-time migration imports legacy UI-written file values into the existing row,
retaining table choices already present. A durable receipt governs removal of those
file keys; later file values are operator overrides and are never re-imported.

## The layered keys

| Variable | Config key | Default | What reads it |
|---|---|---|---|
| `PODIUM_PORT` | `port` | per-instance block | `resolvePort()` |
| `PODIUM_HOOK_PORT` | `hookPort` | per-instance block | `resolveHookPort()` |
| `PODIUM_AGENT_RELAY_PORT` | `agentRelayPort` | per-instance block | `resolveAgentRelayPort()` |
| `PODIUM_AGENT_HOME` | `agentHome` | `$HOME` (named instances isolate) | `resolveAgentHomeDir()` |
| `PODIUM_UPDATE_CHANNEL` | `updateChannel` | `stable` | `resolveUpdateChannel()` |
| `PODIUM_UPDATE_FEED` | `updateFeed` | GitHub Releases | `resolveUpdateFeed()` |
| `PODIUM_UPDATE_FEED_POLLING` | `updateFeedPolling` | `on` | `resolveUpdateFeedPolling()` |
| `PODIUM_DEVELOPMENT` | `features["podium-development"]` | off | `resolveFeatureOverrides()` |
| `PODIUM_AUTH_MODE` | `auth.mode` | `local` | `resolveAuthMode()` |
| `PODIUM_AUTH_SIGN_IN_URL` | `auth.signInUrl` | unset (same-origin `/account/sign-in`) | `resolveAuthSignInUrl()` |
| `PODIUM_MODE` | `mode` | unset (needs setup) | `resolveMode()` |
| `PODIUM_PUBLIC_URL` | `publicUrl` | unset | `resolvePublicUrl()` |
| `PODIUM_APP_URL` | `appUrl` | unset (this server serves its own UI) | `resolveAppUrl()` |
| `PODIUM_ALLOWED_ORIGINS` | `allowedOrigins` | `[]` | `resolveAllowedOrigins()` |
| `PODIUM_UPDATE_SCOPE` | `updateScope` | `all` | `resolveUpdateScope()` |
| `PODIUM_TRANSCRIPT_LAKE` | `transcriptLake` | the Settings toggle, else `on` | `resolveTranscriptLake()` |
| `PODIUM_CONNECT` | `connect.enabled` | `on` | `resolveConnectEnabled()` |
| `PODIUM_CONNECT_URL` | `connect.baseUrl` | `https://connect.podium.do` | `resolveConnectBaseUrl()` |
| `PODIUM_CONNECT_PROBE_KEYS` | `connect.trustedProbeKeys` | `[]` | `resolveConnectProbeKeys()` |

Every one is optional. With none set, an install behaves exactly as it did
before any of them existed.

### `PODIUM_UPDATE_FEED_POLLING`

Set `off`, or set `"updateFeedPolling": false` in this instance's `config.json`, to
stop release feed checks at boot, on the daily clock, and through Check now.
Normal installations default to `on`. This is an operator setting; Podium does
not infer test status from instance names, ports, or runtime mode.

A source publisher may still resolve its own local development feed when it
publishes a target. Validation and multi-instance tooling explicitly set `off`;
tests that exercise a feed can opt in with `on`. Docker update fixtures enable
polling only after wiring their local release host.

### `PODIUM_DEVELOPMENT`

Set `1` on every test and development instance. It turns Settings → Labs →
Podium development on (and locks the toggle), above `config.json`; `0` forces it
off. Telemetry reports carry the enabled Labs flags, so this is how reports from
Podium's own test installs are told apart from real ones
([TELEMETRY.md](TELEMETRY.md)). It is the only Labs flag the environment can set.

For an installed instance whose service does not inherit your shell, set it
in that instance's `config.json` instead:

```json
{ "features": { "podium-development": true } }
```

`scripts/test-instance-feed-policy.sh` writes `PODIUM_DEVELOPMENT=1` (with
`PODIUM_UPDATE_FEED_POLLING=off`) into a provisioned machine's environment, and
VPS lab boxes set it already.

### `PODIUM_MODE`

`all-in-one | daemon | client | server`; anything else fails the boot naming the
accepted list. This is the key whose absence made a headless boot impossible:
`mode` gates the whole data plane through readiness, so a container with a fully
specified environment and an empty state dir still had to be walked through a
setup wizard by a human.

With it set, readiness treats this process as configured, a `config.json` that
disagrees cannot make it stale, and every setup mutation of `mode` refuses.

### `PODIUM_PUBLIC_URL`

Normalized to a **bare origin**, and **`https:` unless the host is loopback**.
The file layer is deliberately unchanged — a self-hosted `http://box.lan:18787`
keeps working — because the file is what an operator typed at setup, while the
environment is what a deployment platform injects, and a platform that can inject
a URL can inject an https one.

**One channel, and changing it is deliberate.** The URL is embedded in every join
token already issued and every paired device's record; replacing it strands all
of them with no way back. `podium setup` asks for a confirmation word before
replacing a URL that is already set, and `--confirm-url-change` answers that
ahead of time for a run that cannot show a prompt. Re-saving the *same* URL is
idempotent and is never questioned.

**Daemons on other computers need `wss` or a trusted network.** The daemon's connection
follows the same rule as this URL. The server judges each daemon connection from how the
request reached it (the scheme, and `trustedProxyHops` for a proxy it was told to trust), never
from what the daemon says: `wss` is encrypted, a daemon on the server's own computer is local,
an address inside the instance setting `daemonLink.trustedNetworks` is trusted, and anything
else is plain. A plain connection from another computer receives no credentials and is
accepted only until February 2027 (`LEGACY(remove-after: 2027-02)`); after that it is refused
at connect. `daemonLink.trustedNetworks` is a list of IPv4 and IPv6 ranges (`100.64.0.0/10`,
`fd7a:115c:a1e0::/48`) that only an admin person may set, in **Settings → Machines → Trusted
networks**; a change applies to machines that are already connected.

### `PODIUM_APP_URL`

Where the web UI is served from **when it is not this server** — the hosted
shape, an `app.` origin in front of an API-only `api.` one. Absent for every
self-hosted install, and absent changes nothing.

It must be an `https:` bare origin, and it must share a registrable domain with
`publicUrl` **unless it also appears in `allowedOrigins`**. The session cookie is
host-only on the API origin and `SameSite=Lax`, so a UI on an unrelated site
could not log in; without this check the failure would be a redirect into a page
that silently cannot authenticate. The boot fails rather than advertising it.

A server with **no web bundle** redirects `/`, `/desktop`, `/mobile` and
`/mobile/*` there. A server that *has* a bundle keeps serving it: redirecting
away from a working local UI would take it from the operator standing at the box.

The whole shape this key belongs to — what the app host must serve, why the two
hosts have to be same-site, and how to reproduce it locally — is
[separate-app-host.md](separate-app-host.md).

### `PODIUM_ALLOWED_ORIGINS`

A comma-separated list of origins allowed to make **credentialed** cross-site
requests. Each entry must be exactly an origin — scheme, host, optional port,
nothing else — so a later `origin === entry` comparison cannot be widened by a
stray path, and a wildcard cannot arrive disguised as a hostname. Duplicates are
dropped, first occurrence wins, order is preserved.

A **present but empty** variable is a deliberate empty list, not "unset".

This one has an env layer where `auth.openMode` deliberately does not, and the
distinction is the point: it widens trust only to an explicit, fully-qualified
list, never to "anyone".

Two boundaries read it, and both treat it as an ADDITIONAL accept path rather
than a replacement for what they already allowed: `isAllowedHttpOrigin` (the CORS
middleware on `/setup`, `/auth`, `/trpc`, `/files` and `/version`) and
`isAllowedWsOrigin` (the `/client` and `/daemon` upgrades). An empty list — every
self-hosted install — leaves both exactly as they were. A refusal is logged once
per distinct origin, host and reason; see
[separate-app-host.md](separate-app-host.md).

The `/trpc` route also enforces this origin policy before executing a procedure.
Cookie and self-hosted open-mode callers must send `Content-Type: application/json`
on every request, including GET queries. Cross-origin browser fetches then need a preflight, which
prevents navigations and forms from triggering queries with side effects. Other
content types, including multipart and binary bodies, are refused. Explicit
`Authorization: Bearer …` callers retain their existing request format and still
pass the normal identity and membership checks.

### `PODIUM_UPDATE_SCOPE`

`all` (default) or `fleet-only`. Under `fleet-only` the deployment replaces the
server binary out-of-band — a container image, a CI deploy — and Podium only ever
updates the **joined machines**.

It is a declaration rather than a runtime probe because the current correctness
is accidental: a container has no parent supervisor, so the local update
participant happens not to start and `canRestartServer` happens to be false —
while the wave planner still holds the host row `coordinator-last` and the UI
still offers a server update that can never land. Under `fleet-only` the
coordinator is **excluded** from planning rather than held, because a hold is
something a human can wait out and this one never resolves.

### `PODIUM_TRANSCRIPT_LAKE`

`on` (default) or `off` — whether a self-hosted server keeps copies of its
machines' transcripts.

What the server stores of a chat:

| | `on` | `off` |
|---|---|---|
| Text of chats run since 0.5.0, with the start and end of long tool outputs | stored | stored: every app shows a chat from the server |
| Messages from before that (older sessions) | copied up from their machine once, in the background | stay on their machine; read from it when you open the chat, and not stored |
| Whole long tool outputs and images | stored | stay on their machine; the chat shows the start and end of an output and an image's name |
| The harness's raw transcript files, and the search index made from them | mirrored into `<stateDir>/transcripts` | not mirrored, not indexed |

With `off`, an older chat opens while its machine is online. While it is
offline, the chat says so, and the messages appear once it is back. If the
machine was removed from Podium, or the agent has deleted its own file (Claude
Code does so after 30 days by default), they can't be shown, and the chat says
that too.

A change counts at once, in both directions:

- Turning it off stops every upload that is still running. Copies the server
  already holds stay there. After an update from 0.4.0 that includes the
  messages of the last 14 days, which 0.4.0 already kept on the server.
- Turning it on starts the copy of older chats. Tool outputs and images of the
  time it was off are not copied later.

This one is a **user-facing choice first**: Settings → Privacy carries "Keep a
copy of every transcript on the server", stored as an instance-tier settings
row, and the env and config layers sit *above* it (they are read at start). An
untouched toggle is not "off" — it is nobody having chosen, and the built-in
answer is on. When a deployment sets either layer, the toggle renders locked
**at the value the deployment chose**, naming the layer: a disabled control that
is also wrong would be worse than no control at all.

A hosted server always stores the messages, outputs and images of its chats;
there this key is about the raw transcript files only.

### `PODIUM_FILE_STORAGE_*`

Where user files live: issue artifacts, uploads and the transcript lake. Not a
layered key (it has no Settings control); `resolveFileStorage()` applies the same
order, **env → `config.fileStorage` → `local`**, once at server boot.

| Variable | Config key | What it sets |
|---|---|---|
| `PODIUM_FILE_STORAGE_BACKEND` | `fileStorage.backend` | `local` (default): under the state directory. `s3`: one S3-compatible bucket, a prefix per workspace |
| `PODIUM_FILE_STORAGE_ENDPOINT` | `fileStorage.endpoint` | the provider's bare https origin (http only on loopback) |
| `PODIUM_FILE_STORAGE_BUCKET` | `fileStorage.bucket` | the bucket name |
| `PODIUM_FILE_STORAGE_REGION` | `fileStorage.region` | the region; `auto` on Cloudflare R2 |
| `PODIUM_FILE_STORAGE_ACCESS_KEY_ID` | — (env only) | the bucket's access key id |
| `PODIUM_FILE_STORAGE_SECRET_ACCESS_KEY` | — (env only) | the bucket's secret key |

The key pair has no file layer, so a secret is never written to `config.json`.
Every problem fails the server's start with a message naming the variable or key
to fix: an `s3` backend without its endpoint, bucket, region or key pair, and also
any bucket field or key set while the backend resolves to `local`, which is a
deployment that meant `s3` and would otherwise keep files on a disk it does not
keep. A self-hosted operator may choose `s3` too; it is supported, not advertised.

**Several processes on one `local` store.** The server's processes (api, machine, Sync,
background worker, and the children a default server starts, on Windows too) may share one
state directory's files. Their conditional writes stay correct between processes because the
local store uses file-system steps that are atomic there: a hard link for "write only if absent"
and a per-key lock file made with exclusive create for the rest. That holds on ONE host and ONE
mount of a local file system: ext4, xfs, btrfs, APFS, and NTFS on Windows. A volume that several
containers on one host share is fine. A network mount (NFS, SMB) is not: hard links and exclusive
create may not be atomic there; use `s3`. A FAT or exFAT disk has no hard links; the store finds
that out once and uses the lock file there too.

**Every process reaches the same files.** A server with more than one process must give all of
them the same file storage: the same state directory on one host for `local`, or the same
bucket for `s3`. One process often writes a file that another reads. A save from the editor is
the clearest case: the api process that takes the save stores its text, and the machine process
that holds the machine's link reads it back for the machine. The text stays in file storage
until the save ends, so a saved file (perhaps a `.env`) is protected at rest only as well as the
configured storage protects it.

### `PODIUM_BLOB_DELETE_DELAY_DAYS`

A non-negative whole number of days to retain deleted files, default **0**. At 0,
ordinary file deletes run immediately after the database transaction commits, preserving
self-hosted behavior. A positive value keeps the bytes in storage until the window ends;
the background worker's `blob.delete-due` job then removes them in bounded batches. The
deletion request commits in the same transaction that removes the file's reference, and
the orphan audit leaves pending files alone. An object written again after the deletion
request is kept.

The deleted workspace's `workspace.purge-blobs` job uses the same setting, measured from
the workspace purge. Hosted deployments set it to the database backup retention window
(14 days recommended), so a restored database can still find its files. Set the same value
on every server role and worker. Retained bytes still count toward stored file usage.

### `PODIUM_CONNECT`, `PODIUM_CONNECT_URL`, `PODIUM_CONNECT_PROBE_KEYS`

Podium Connect is the small service at `connect.podium.do` that lets a client
find where this installation is reachable **today** — the URL a quick tunnel handed
out this morning, or the new server after a transfer — and that checks, from the
public internet, whether the public URL you typed actually works.

`PODIUM_CONNECT` is `on` (default) or `off`. While on, a server with a public URL
registers its installation id and public key once, then publishes its public URL on
start, whenever that URL changes, after a transfer, and daily. Nothing is sent before
a public URL exists, and nothing identifying beyond the id and the URL is ever sent.
`off` clears the published record and stops. Every request is signed with the key in
`<stateDir>/installation.json`, which moves with the installation on a server transfer.

`PODIUM_CONNECT_URL` points the server at another Connect — a development stage on
`workers.dev`, or a local worker on `http://localhost`. It must be a bare origin.

`PODIUM_CONNECT_PROBE_KEYS` is a comma-separated list of extra `ed25519:` keys whose
signed reachability probes `GET /.well-known/podium` will answer, beyond the built-in
Podium Cloud key. A probe by any other key gets a 404, so the installation key never
signs for a stranger.

## `uiUrl` — the client-side mirror of `appUrl`

`appUrl` is what a **server** advertises. `uiUrl` is what a **joined machine or
client** remembers about the server it dials, and it is written into that
machine's own `config.json` by `podium join-config`, `podium set-server` and the
setup screen, from the remote's `/version`. It has no env layer and is not
something to set by hand.

The two are separate keys because they answer opposite questions on the same
file: `appUrl` is "the UI I advertise", `uiUrl` is "the UI for the server I
dial". A box that is a client today and a server tomorrow would otherwise have
one field holding two answers.

The desktop shell is the only reader. In client or daemon mode it loads `uiUrl`
in the window instead of the server URL, and grants its native bridge to that
origin; everything else — the daemon's connection, the update feed, the session
cookie — still keys off `serverUrl`. Absent, which is every self-hosted install,
means "the UI is the server" and the shell behaves exactly as it always has.

Re-pointing a machine always re-decides it, including clearing it: a rotated
server URL can be a different deployment, and the previous one's app host would
then be an address the window must not open.

## The file-only keys, and why

Two keys have **no** env layer, deliberately:

- **`features`** — operator feature-flag overrides. These enable hidden code
  paths.
- **`auth.openMode`** — serves everything without a login.

One turns off authentication and the other runs code that is otherwise not
reachable. Neither should be settable from a process environment that a
supervisor, a container platform, or a stray `.env` file can populate by
accident. They are file-and-command only.

## The delta gap cutoff — `sync.deltaGapCutoff`

A client that reconnects catches up on every record that changed while it was away
(`GET /sync/delta`), and its socket resumes from its own position. The first socket of a
workspace in a server process would otherwise be handed the whole gap over the socket,
change by change. Past the gap cutoff it is not: the socket is resumed but framed from the
head, and the client heals the gap over the collapsed `GET /sync/delta` (next section). This
is always on; there is no switch.

```json
{ "sync": { "deltaGapCutoff": 17000 } }
```

- **The threshold**, `sync.deltaGapCutoff`, is a number of changes, default **17,000**.
  File only. A value that is not a positive whole number is ignored and the default
  applies. The default is where a replay passes a full reload in bytes on a measured
  instance: a replayed change averages about 1.9 KB, a reloaded record about 0.93 KB, and
  a full reload is about 35,000 records.
- **What counts** is the gap: every change in the feed between the client's position and
  the head, whether the client may see it or not. It is known from the head alone, so the
  decision reads no change and no settings row.
- **Where it applies.** At socket resume only: a gap over the threshold and up to the scan
  bound is resumed and framed from the head; past the scan bound the socket is answered
  with `feedResyncRequired` (reason `gap-too-large`) and the client reloads. An access change
  inside the gap makes either answer a rescope, as for a position past retention.
  `GET /sync/delta` is bounded by the scan bound alone.
- **Client versions.** A client states its wire version on every sync request
  (`Podium-Wire-Version`) and is told `gap-too-large`; it reloads. A request that states
  no version comes from a client below the window and is refused with 426. The client keeps
  its rows on screen during the reload and keeps its queued changes.
- **Logs.** Every `sync transfer finished` line of a delta carries `gap`. A refused one has
  outcome `gap-too-large` and recovery reason `gap-cutoff`.

## The collapsed delta — `sync.deltaCollapseScanBound`

A record edited a thousand times while a device was away would be sent a thousand times by a
replay of the log. `GET /sync/delta` instead sends each changed record once, in its latest
state in the gap. It is still a delta: it advances the client's position, carries removals
and visibility changes, and needs no client change. This is always on; there is no switch.

```json
{ "sync": { "deltaCollapseScanBound": 200000 } }
```

- **What is still sent more than once.** Every change that carries the command that caused
  it (a client retires its pending edit from that change), and every change of a record type
  declared as a series of steps (none today). Such changes go in feed order, so a record can
  appear more than once.
- **The scan bound**, `sync.deltaCollapseScanBound`, is a number of changes, default
  **200,000**. File only; a value that is not a positive whole number is ignored. Before its
  first byte the collapsed answer reads the name of every change in the gap, through an
  index that holds the names alone, so the bound is set from how long that read takes: at
  200,000 changes over 5,000 records the first byte left after half a second on SQLite and
  under two seconds on Postgres. A gap above it is refused with `gap-too-large` (an older
  client is told `compacted-or-unknown`), and the client reloads.
- **With the gap cutoff.** The scan bound is the only bound on `GET /sync/delta`: a gap up
  to it is served collapsed, whatever the gap cutoff says. The gap cutoff decides only how a
  socket resumes (previous section).
- **Reads.** Both thresholds are read from `config.json` through the server's cached copy,
  once per delta or resume and never per row; no feature switch or settings row is read.
- **Logs.** The `sync transfer finished` line of every delta carries `collapsed`
  (`true`/`false`). A collapsed one also carries `scanBound` and `scanned` (the names read
  before the first byte); `rows` is the rows sent and `firstByteMs` the time to the first
  byte.
- **Retired switches.** The hidden features `sync-delta-gap-cutoff` and `sync-delta-collapse`
  are gone. A `features` entry that still names either is ignored, without an error or a
  warning, and can be deleted at leisure.

<!-- LEGACY(remove-after: 2027-04): documents the uncollapsed replay fallback; removing it drops the uncollapsed replay path and the `sync.deltaCatchUp` setting. -->
### The replay fallback — `sync.deltaCatchUp` (until April 2027)

An emergency way back to the catch-up as it was before the gap cutoff and the collapsed
delta, kept until April 2027 and then removed with the code behind it.

```json
{ "sync": { "deltaCatchUp": "replay" } }
```

- `"replay"`: `GET /sync/delta` sends every change in the gap, unbounded, and a socket
  resume is never refused or framed from the head for its gap. The two thresholds above are
  not read. The log line carries `collapsed: false` and no `scanBound`.
- `"collapsed"`, any other value, or no value: the collapsed catch-up described above.
- It is read **once at server start**; a change needs a restart. File only.

## `PODIUM_VAULT_KEY_FILE` — a path, never the key

The vault that encrypts stored secrets is unlocked by a key file kept outside the
state directory (see [data-and-upgrades.md](data-and-upgrades.md#the-vault-key)).
`PODIUM_VAULT_KEY_FILE` names that file, for a container or a service manager that
mounts the key as a secret; without it the server uses
`$XDG_CONFIG_HOME/podium/vault-<instance>.key`, else
`~/.config/podium/vault-<instance>.key`. It is not a layered key: there is no
`config.json` or settings value, and the key itself is never read from an
environment variable. The file must be readable by its owner only. One that group
or others can read is refused, with a message naming it. A self-hosted server still
starts, with the vault unable to store or open secrets until the mode is `0600`,
and creates a missing key on the first wrap. Hosted writers require a provisioned
key before startup and never create one: set `PODIUM_VAULT_KEY_FILE` to the same
shared key file in every API, machine and worker process. Sync can run without a key
and keeps its vaults locked. A missing or unusable key refuses a hosted writer's boot.
A root using `startBackgroundWorker` passes
`mode: 'hosted'` to apply the same requirement.
`podium vault status` shows the path and the state.

The file accepts a single 32-byte base64 key, or a JSON key ring:
`{"current":"<base64 key>","previous":["<base64 key>"]}`. Every entry must decode
to 32 bytes, and duplicate keys are refused. New data keys are wrapped with
`current`; existing wraps select their key by the stored `key_id`. The worker's
`vault.rewrap` job visits up to 50 workspace vaults per run, including dormant and
suspended workspaces, and rewraps the install vault too. It repeats every five
minutes, preserving data keys, secret ciphertext and timestamps. See
[outside key rotation](data-and-upgrades.md#outside-key-rotation) for the rollout
and the checks required before removing a previous key.

Back the key file up with the database, every time. Besides the stored credentials,
it opens the installation's identity key and its update signing key (POD-8454): a
self-hosted server whose key file is lost cannot start on its database, and no
reset brings those two back. A start without the file fails with an error naming
the path and telling you to restore it from your backup.

## `PODIUM_LOOP_PROFILE` — layered, but not a layered key

`loopProfile` in `config.json`, `PODIUM_LOOP_PROFILE` in the environment, four
values: `off`, `accounting`, `attribution`, `full`. It says how much the server
and the daemon measure their own event loops, and each level installs what the
one before it does and more — `accounting` is the probe timer, the per-second
`/proc` sampling and the per-minute file under `<stateDir>/perf`; `attribution`
adds the SQL, scheduler and frame seams; `full` adds stack capture.

It follows the same env → file order as the keys above, and is written out
separately (`resolveLoopProfileLevel()`) for two reasons. Its default is not a
constant: absent everywhere, it is `attribution` on the `dev` channel and on a
source run, and `off` otherwise, so a customer install pays nothing and a
development install is always already measuring. And a value that is not one of
the four names is REFUSED with a startup warning and the next layer answers,
where a layered key would fail the boot — this is a diagnostic, and it must not
be able to take a server down. (`PODIUM_LOOP_PROFILE=1`, the boolean flag this
replaced, is exactly that case.)

A TEST RUN is the one exception to that default: with `VITEST` set, or
`NODE_ENV` exactly `test`, and no level named anywhere, the level is `off`. The
suite runs from source, so it would otherwise inherit the source-run answer and
every test file in the repository would install the SQL and scheduler seams —
and write per-minute records under `<stateDir>/perf` — for numbers none of them
reads. The exception is checked below both layers, so a test that exercises the
instrument names its level in `PODIUM_LOOP_PROFILE` and still gets it.

The parent states the level it resolved to its server and daemon children, so
the two processes cannot disagree about what they are measuring.

## `PODIUM_SERVER_ROLES` — the parts one server process runs

The server binary is one program with several parts. A process runs a mix of
`api`, `machine` and `worker`, but never `api` and `machine` together: that list
refuses the start, on a self-hosted server too. With none named a process runs
`api` and `worker`, and starts the rest as its children: a self-hosted install is
still one service on one port, with SQLite and nothing to configure (below). The
Sync process (`sync`) is always a process of its own: a self-hosted server starts
one as its child, and a hosted deployment runs a pool of `sync` processes. A hosted
deployment runs a pool of processes per role over one Postgres.

| Role | What the process runs |
|---|---|
| `api` | The HTTP app: tRPC commands and queries, `/sync/*` bootstrap and pages (and the sync worker thread behind them), files, setup and sign-in routes, `/mcp`, the web bundles, `/version`; the local control socket and the Podium Connect publisher. It loads a workspace's data (its store, files and identity) on the first request that names it and drops it when idle; it never holds a workspace's session objects, and no request it serves can reach one: each reads and writes rows, creates a machine command, or passes a machine query to the process that holds the machine. |
| `machine` | The client request socket (`/client`: terminals, presence, topics, drafts and views; it carries no saved data, POD-7769), the daemon links (`/daemon`, `/machine`) and their heartbeats, and the pipe other processes pass machine queries over (`PODIUM_INTERNAL_*`, below). It loads a workspace's live state (its sessions, machines and messaging) after a link or client socket is admitted, and runs that workspace's loops: the effect runner and its sweep, machine nudges and commands, and the quota sampler and backfill. On a self-hosted server it also runs the update target's resolution and refresh, the update reconciler's boot sweep, the update rollout and its operations engine, and the telemetry emitter. |
| `sync` | The Sync process, alone: client apps' saved-data sockets (`/feed`) and the change-log followers behind them. It reads the database and never writes (its connection is read only), serves any workspace of its database, and answers `/feed`, `/health`, `/ready` and `/version` only. It cannot be listed with another role. |
| `worker` | Background work that needs no workspace loaded: the background jobs (below), the sweep of temp files left by interrupted writes and, in a process that also holds the self-hosted workspace, the sign-in carry-over sweep, the transcript lake conversion and the recovery-snapshot catalogue. A worker-only process builds no workspace composition and no session registry. |

**Workspaces load on demand.** A process serves many workspaces. A hosted process is started
with no workspace: the composition root names none, and hands the server only a function that
gives each workspace's identity seam (`startServer({ mode: 'hosted', workspaces: { identity } })`;
its background worker root takes the same function). Its `api`
role loads a workspace's data on the first request that names it; its `machine` role loads the
workspace's live state only once a daemon link or a client socket of that workspace is admitted,
and drops it 60 seconds after the last one closed (a workspace that admitted nobody is dropped at
once). A self-hosted server holds its one workspace for its whole life, through the same code.
Public `/version` probes omit load figures. Hosted operators can use the authenticated
`/operator/version` route to see how many workspaces a process holds. With the local file
storage backend, the self-hosted workspace keeps its files in the state folder itself and any other
workspace has its own folder, `workspaces/<id>/`, so one folder never holds two workspaces' files.

**Limits per workspace and per process** (POD-8093), so that many workspaces in one process cannot
starve each other. Each is a process setting read once at start; a malformed value fails the start,
naming it. None applies to a self-hosted server's permanent workspace. The HTTP limit applies to
every hosted workspace, including one held permanently.

| Setting | Default | What it bounds |
|---|---|---|
| `PODIUM_WORKSPACE_LOAD_CONCURRENCY` | 4 | Loads each data or live host runs at once. The others wait in one queue per host, in the order they were asked for; a caller waits at most 15 seconds and is then answered `503 workspace_loading` with `Retry-After: 2` (a client socket is accepted and closed with 4503, so the client app redials), while its load keeps its place and stays loaded for the idle time. Long writes are not limited here: five long writes in five workspaces can hold every Postgres write slot for up to the 60-second write budget. |
| `PODIUM_WORKSPACE_MAX_LOADED` | 500 | Workspaces each data or live host holds. A new one past it takes the place of an idle one (no hold, waiting for its idle time), else is refused `503 server_at_capacity`. Also the number of workspaces whose write metrics a process keeps. |
| `PODIUM_WORKSPACE_CLIENT_SOCKETS` | 200 | Open `/client` sockets of one workspace in one process. One more is accepted and closed at once with 4429 `workspace_connection_limit`. |
| `PODIUM_WORKSPACE_DAEMON_LINKS` | 100 | Authenticated daemon links (`/daemon`, `/machine`) of one workspace in one process. A link past the limit closes with 4430 `workspace_machine_limit`; challenge sockets do not count. |
| `PODIUM_WORKSPACE_HTTP_REQUESTS` | 8 | In-flight HTTP requests of one hosted workspace in one api process, counted after the workspace edge admits the request and before body parsing or handlers. A slot lasts until the response body ends, fails or is cancelled. One more answers `429 workspace_http_limit` with `Retry-After: 1`; other workspaces retain their own slots. Unbound routes, preflights and socket upgrades use no HTTP slot. |

Unproven `/daemon` and `/machine` sockets share a separate pending budget: eight per workspace
and sixteen per caller address (IPv4 address or IPv6 /64) in each process. The reservation starts before the socket's data
hold and ends on authentication or close. Excess upgrades receive `429 daemon_admission_limit`
with `Retry-After: 1`. Suspended workspaces use the same pending budget. Permanently held
workspaces are exempt. Rejected or ignored handshakes close immediately and count as admission
refusals; the absolute hello deadline still bounds peers that stay silent.

A tRPC HTTP request carries at most 10 procedures. A larger GET or POST batch answers 400
before any procedure runs. The web, phone and CLI clients split larger bursts into batches
of at most 10. This bounds calls per request; the workspace HTTP limit bounds requests at once.

**Traffic rates per workspace and per socket** (POD-8459), so that one workspace's traffic cannot
take a shared process's event loop from the others. Each is a token bucket in the process's memory
that holds 4 seconds of its rate (the burst), refilled as it is read; no statement is run for it.
Counting is per process: they protect that process's own loop. Each is a process setting read once
at start; a malformed value fails the start, naming it. None applies to a workspace held
permanently (a self-hosted server's one workspace).

| Setting | Default | Per | Over the rate |
|---|---|---|---|
| `PODIUM_WORKSPACE_CLIENT_FRAMES_PER_SECOND` | 50 | `/client` socket | The frame is dropped unread, and the socket gets one `rateLimited` notice a second at most. A socket whose drops go on, with no second free of them, for 30 seconds is closed with 4431 `workspace_rate_limited`; a client app redials it after 5 seconds and shows it as reconnecting. Its liveness `ping` is not counted. |
| `PODIUM_WORKSPACE_DAEMON_FRAMES_PER_SECOND` | 500 | daemon link | The frame is held, in order, and handled as the bucket refills: never dropped. A link holding more than 32 MiB of frames, or held back by any of its rates without a break for 30 seconds, is closed with 4431; its machine redials after 5 seconds, doubling to a minute with each such close (back to 5 seconds once a link stayed up two minutes), and sends the reports the server has not confirmed again. Frames waiting only for their handlers (a slow store) never count toward the 30 seconds. |
| `PODIUM_WORKSPACE_DAEMON_BYTES_PER_SECOND` | 8388608 | daemon link | Counted after inflate: a compressible frame costs what it parses to, not its size on the wire. Held as above. |
| `PODIUM_WORKSPACE_DAEMON_WORKSPACE_BYTES_PER_SECOND` | 16777216 | workspace, all daemon links summed | Held as above. |
| `PODIUM_WORKSPACE_DAEMON_HANDLING_MS_PER_SECOND` | 250 | daemon link | Milliseconds of the process's loop the link's frames took, parse and synchronous handling, charged after each frame ran. A link in debt has its next frames held until it is repaid. |
| `PODIUM_WORKSPACE_DAEMON_WORKSPACE_HANDLING_MS_PER_SECOND` | 400 | workspace, all daemon links summed | Held as above. |
| `PODIUM_WORKSPACE_TERMINAL_INPUT_BYTES_PER_SECOND` | 65536 | workspace | The input is dropped, with the same notice. |
| `PODIUM_WORKSPACE_TERMINAL_OUTPUT_BYTES_PER_SECOND` | 4194304 | workspace, all viewers summed | The frame is not sent to that viewer, as if its socket were slow: on a session with pictures the viewer is sent the latest screen instead. |
| `PODIUM_WORKSPACE_MACHINE_QUERIES_PER_SECOND` | 20 | workspace | The query is refused `workspace-rate-limited` (429), before it reaches the machine. |
| `PODIUM_WORKSPACE_MACHINE_COMMANDS_PER_SECOND` | 10 | workspace | The creation is refused `workspace-rate-limited` (429 where it answers a request). A command that exists already does not count, and a command that stops work is never refused. |

**What daemon links hold** (POD-8714). A daemon frame handed to its handler is *in flight* until
the handler settles; a frame waiting for its rates is *held*. Both are counted in bytes after
inflate. One link has at most 64 frames and 16 MiB in flight; one workspace's links 32 MiB in
flight and 64 MiB held; the process's links together `PODIUM_DAEMON_LINK_MEMORY_BYTES`, half in
flight and half held (default: a sixteenth of the machine's memory, at least 128 MiB, at most
1 GiB). A frame past an in-flight budget waits, held. A workspace holding past its budget loses
its largest link, and the process holding past its own loses the largest link of the workspace
holding the most, closed with 4431. A daemon text frame larger than 1 MiB is closed with 1009
before it is parsed, unless it starts with the type of one of the three larger messages (a report
batch, a machine query answer, a command file write) and is within that message's bound. One
machine has at most four report frames waiting to be saved; a fifth is refused unread, and the
machine sends its unconfirmed reports again on its next link.

**Transcripts every workspace retains** (POD-8714). Beside each session's 8 MiB window and each
workspace's 64 MiB, a machine process keeps one budget for all its workspaces together,
`PODIUM_TRANSCRIPT_PROCESS_BYTES` (default: an eighth of the machine's memory, at least 256 MiB, at
most 4 GiB; at least 64 MiB if set). Past it, the workspace updated least recently gives up its
oldest rows first; older history stays available by paging.

`/operator/version` reports the rates and what each refused since start, as process totals. The operator
route `GET /operator/workspaces` reports each workspace's event-loop time in the last minute and
the ten workspaces that took the most (`process.topLoopTime`).

An `api` process applies the same load gate, capacity and load wait to its data host. A cold
anonymous `GET /auth/status` is answered from shared identity without loading workspace data;
unknown and inaccessible workspace ids receive the same signed-out answer. A hosted request
that proves no active member drops a composition loaded only for it once its response body ends,
whatever status its handler returns. Credential routes still prove their own passwords,
invitations or tokens. Three more limits have no setting:

- **Failed admissions, hosted only.** A process counts the admissions it refused (a wrong
  credential, an unknown pairing code or machine, a non-member) by the caller's address (an IPv6
  caller by its /64), and by
  workspace and caller's address, never by workspace alone: a workspace id is no secret, and such a
  count would let anybody lock the workspace out. Ten refusals of one key inside a minute, and every
  new request or upgrade with that key is refused `429 admission_refused` (`Retry-After: 60`) for a
  minute, before the workspace is loaded. The caller's address is the socket's peer, or, when the
  peer matches an entry in `PODIUM_ROUTER_ADDRESSES` (comma-separated IPv4 or IPv6 addresses or
  CIDR prefixes, for example `192.0.2.10,198.51.100.0/24,fd00:1234::/64`; the setting now holds
  the front's (Caddy's) addresses),
  the last `x-forwarded-for` entry, which the front overwrites. Prefixes allow the front's
  machines to receive their addresses at boot. Only include ranges reserved for trusted
  fronts: every peer inside a prefix can supply that forwarded entry. Prefix lengths range
  from 0 to 32 for IPv4 and 0 to 128 for IPv6; a bare address trusts only that address.
  IPv4 peers mapped into IPv6 also match IPv4 entries. Spaces around entries and blank entries
  are ignored; leaving the setting empty trusts no front. A malformed address or prefix fails
  the process's start with an error naming `PODIUM_ROUTER_ADDRESSES` and the offending entry.
  A caller that reaches the process directly cannot choose its own key. Leave the front out of
  the setting and every caller behind it shares the front's one key. The Sync process counts the
  same way. A self-hosted server does not count: its callers often share one address.
- **Read leases, hosted on Postgres.** One workspace's reads hold at most 3 of a process's
  pooled read connections at once; a fourth waits up to the pool's 5-second acquisition timeout,
  then fails as a pool timeout does. A read nested in a read of the same workspace takes none.
- **Queued bytes.** One workspace's client sockets may hold at most a quarter of the process's
  256 MB of queued client bytes; a reliable frame that cannot fit ends its own socket, never a
  socket of another workspace. A self-hosted server's one workspace keeps the whole.

The hosted `/operator/version` route reports running and queued loads, limits, and totals for
loads, drops and refusals by code since start. It omits workspace IDs.

**A hosted deployment must run at least one worker-only process** (`--roles worker`). With
a role list, only a worker-only process runs the background jobs (POD-7291, below); a process
listed `api,machine,worker` runs the janitor and the other worker loops but no job, and says so in
a warning at start. With no worker-only process, no background job runs anywhere.

Migrating the database is not a role. On Postgres it is the deploy step
`podium server migrate --database <url>`, run before any server process starts.

Name the roles in one of three places, first one wins:

1. `startServerProcess({ roles: ['api', 'worker'] })`, for a composition root
   (`startServer` refuses `sync`: the Sync process is another program, which
   `startServerProcess` hands over to before anything of the serving process loads);
2. `podium server --roles api,worker`;
3. `PODIUM_SERVER_ROLES=api,worker` in the process's environment.

The list is comma-separated; spaces around names are ignored. An unknown name
(`room` among them: live traffic is the `machine` role's), an empty list, `api`
together with `machine`, or `sync` together with any other role fails the boot (the CLI reports it as a usage error
before anything starts), naming the accepted roles: a process that runs less
than it was asked to must not come up looking healthy. `--roles` belongs to
`podium server` only; `all-in-one` hosts a daemon beside its server, which starts
its children like any self-hosted server.

What a process without a role does not do: it opens none of that role's
listeners, sockets, timers or loops. Concretely:

- Without `api` or `machine` there is no public listener. A worker-only process
  listens on `127.0.0.1` on a port of its own, which answers `/health`, `/ready`, `/version` and the
  janitor's maintenance channel only.
- With `machine` but not `api`, the listener answers `/client`, `/daemon` and
  `/machine` upgrades, `/health`, `/ready` and `/version`, and every other HTTP path (`/feed` included)
  with 404.
- With `api` but not `machine`, socket paths answer 404.
- A `sync` process answers `/feed`, `/health`, `/ready` and `/version`, and every other path
  with 404.

### `PODIUM_METRICS` and `PODIUM_METRICS_PORT`

Set `PODIUM_METRICS=1` to expose Prometheus text at `GET /metrics` on a separate listener.
The default is off. Each process needs a free port, by default 9091. The application
listener always returns 404 for this path. The scrape listener binds to loopback except on
Fly Machines with `FLY_PRIVATE_IP`, where the private scraper requires an IPv4 listener on
`0.0.0.0`. Keep that port out of public services. It has no authentication.

A scrape reads the database once to check reachability and reports the previous job scan's
due count, process readiness, workspace totals, open sockets, request and job counters,
and duration histograms in seconds. Route labels are registered patterns or a fixed fallback.
No scrape contains workspace IDs. The native event loop histogram is converted to cumulative
buckets using its percentile ranks, retaining counts across the runtime summary's resets.

### `PODIUM_INTERNAL_*` — the pipe between server processes

A machine query (a question to a machine, POD-8022) asked in a process that does not hold the
machine's daemon link is passed to the process that does, and the answer is passed back
(POD-8030). The table `machine_links` says which process holds which link and at what address;
every process with the `machine` role listens on a private pipe for these calls, and every
process (the background worker included) can call it. Nothing of a query is saved.

**Self-hosted: nothing to configure.** With none of the variables below set, the pipe is a Unix
socket in the state folder, `<state>/machine-links/pipe.sock` (folder 0700, socket 0600; a path
too long for the platform moves it to an owner-only folder `podium-links-<uid>` under the system
temp folder). On Windows it is a loopback port with a secret made at each start, which the
server hands to its background worker child. The pipe counts as private, so every query kind
crosses it.

A hosted deployment's public entry is Caddy, generated from the server's `FRONT_CONTRACT`
(`apps/hosted-server/front/caddy.ts` in podium-cloud): it sends `/live/<slot>/…` to that slot's
machine process with the prefix stripped, `/feed` to Sync, and every other path to an api
process round robin. The front's addresses are what `PODIUM_ROUTER_ADDRESSES` holds.

**A hosted deployment** sets these on its processes:

| Variable | Set on | Meaning |
|---|---|---|
| `PODIUM_INTERNAL_SECRET` | every process | The current shared secret every call carries; at least 32 characters. Listeners compare both accepted secrets in constant time. A call without an accepted secret is answered 401. |
| `PODIUM_INTERNAL_SECRET_PREVIOUS` | every process, optional | An additional secret listeners accept during rotation; at least 32 characters and different from `PODIUM_INTERNAL_SECRET`. Callers always send the current secret. Unset outside rotation. |
| `PODIUM_INTERNAL_LISTEN` | `machine` processes | Where the internal listener binds, `<host>:<port>` (for example `0.0.0.0:18790`). A listener of its own, apart from the public one. |
| `PODIUM_INTERNAL_URL` | `machine` processes | The address the other processes reach this one at, `http://` or `https://`, with no credentials (for example `http://machine.example:18790`). Each process advertises its own. |
| `PODIUM_INTERNAL_ENCRYPTED` | every process, optional | `1` or `true` when the deployment's internal network is encrypted (a mesh with mTLS, a private link). Default `0`. |
| `PODIUM_INTERNAL_MAX_IN_FLIGHT` | `machine` processes, optional | Maximum concurrent calls on each listener across all workspaces. Default `64`. |
| `PODIUM_INTERNAL_MAX_IN_FLIGHT_PER_WORKSPACE` | `machine` processes, optional | Maximum concurrent calls from one workspace on each listener. Default `8`. |

Both limits take positive whole numbers. They also apply to the local pipe. Setting just the
limits keeps that pipe local. Machine queries and live control calls share the slots, including
while the listener reads their bodies. At either limit the listener immediately answers
`busy` and the client app asks the person to try again. The machine stays connected.
The `holds` ownership check bypasses both limits and goes directly to the live workspace lookup.

Each `/machine-query` request names its workspace in the `x-podium-internal-workspace` header so the listener can check both
limits before reading the body. The listener rejects a missing header or a mismatch with the
workspace in the body. Callers and listeners ship in the same release; mixed versions are not
supported.

A `machine` process with the secret but without a listen address and an advertised address, a
short secret, an equal current and previous secret, or a malformed value fails the boot,
naming the variable. A previous secret without a current one also fails the boot.

### The live directory

Client apps and daemons ask `GET /live/where?workspace=<id or slug>&use=client|daemon|machine|desktop-stream`
where their workspace is live. The answer names the process that holds the workspace (its slot),
the base URL to dial and a connect token that lasts 60 seconds. They dial `<base>/client`,
`/daemon`, `/machine` or `/desktop-stream/…` with `?workspace=<id>&t=<token>`. A process with the
`machine` role checks the token before anything else and refuses a dial without a valid one with
`401 connect_token_invalid`, before it looks up or loads the workspace. A daemon proves its
machine in the `Podium-Machine-Proof` header. A daemon below the server's wire window gets
`426 daemon_update_required` with its update grant.

**Self-hosted: nothing to configure.** The server makes a connect key at each start and hands it
to its machine child. The answer's base is the origin the request addressed.

**A hosted deployment** sets these on its processes:

| Variable | Set on | Meaning |
|---|---|---|
| `PODIUM_LIVE_CONNECT_KEY` | `api` and `machine` processes | The key connect tokens are signed with; at least 32 characters. A hosted `api` process without it answers `/live/where` with `503 live_directory_unconfigured`. |
| `PODIUM_LIVE_CONNECT_KEY_PREVIOUS` | `api` and `machine` processes, optional | A previous key that is still accepted during rotation; at least 32 characters. Tokens are always signed with the current key. |
| `PODIUM_LIVE_SLOTS` | `api` and `machine` processes | A JSON array of the processes that hold workspaces live: `[{"slot":"m1","address":"http://machine.example:18790","base":"https://podium.example/live/m1"}]`. A slot name has 1 to 32 lower-case letters, digits or hyphens. `address` is the process's `PODIUM_INTERNAL_URL`. `base` is the public URL the front (Caddy) routes to it (`/live/<slot>`). A `machine` process finds its own slot by its `PODIUM_INTERNAL_URL`, and fails its start if it is not in the list. |

The directory answers the slot of the process that holds the workspace. When no process holds it,
the directory places it on the ready process that holds the fewest workspaces, below
`PODIUM_WORKSPACE_MAX_LOADED`. With none ready it answers `503 server_at_capacity`.

A hosted `api` process resolves a slug, in `Podium-Workspace` or in `?workspace=` when the value
is not an id, through the hosted edition. `machine` and Sync processes take the id only. Every
process answers `404` to `/operator`, `/platform/operator` and `/metrics` when the request comes
from a front address in `PODIUM_ROUTER_ADDRESSES`. `POST /operator/workspaces/<id>/take` on a
`machine` process moves a workspace there: the old holder lets go first.

**Rolling secret rotation:** first deploy support for both settings everywhere while retaining
the existing current secret. Then finish each roll across every pool before starting the next:

1. Keep `PODIUM_INTERNAL_SECRET` at the old value and set `PODIUM_INTERNAL_SECRET_PREVIOUS`
   to the new value. Roll every process: callers still send old, and listeners learn new.
2. Set `PODIUM_INTERNAL_SECRET` to new and `PODIUM_INTERNAL_SECRET_PREVIOUS` to old on every
   pool; roll every process. All listeners accept either value while callers switch to new.
3. After every process sends new, remove `PODIUM_INTERNAL_SECRET_PREVIOUS` and roll again.
   Listeners now refuse old.

The first roll is necessary even though the optional setting is named "previous": switching
callers before every listener accepts new would cause 401 responses during the roll.

The deployment must keep the internal port off the public listener and its load balancer: only
other server processes reach it. A query kind that may carry a secret (a login file) crosses the
pipe only when the address is `https://`, a loopback address, or `PODIUM_INTERNAL_ENCRYPTED` is
set; otherwise it is refused with `unsafe-link` and nothing is sent.

### `PODIUM_MCP_URL` — where agents reach `/mcp`

A session's agent is started with the server's own tools mounted: an MCP server at the
`/mcp` route. The route is an `api` part, but the start is resolved by the process that
holds the daemon's link (`machine`), so every process must know the route's URL. Each
answers, first one wins:

1. `PODIUM_MCP_URL` in the process's environment, an absolute `https://` or `http://` URL
   with no credentials. A split deployment sets the same value on every process.
2. In a process that serves `api`: its own listener, `http://127.0.0.1:<port>/mcp`. This is
   every self-hosted install, where nothing needs setting.
3. The public URL (`PODIUM_PUBLIC_URL` / `publicUrl`) with the path `/mcp`.

A `machine` process that finds none warns at start, and its agents start without the
server's tools. A hosted server adds the session's workspace to the URL.

Every process logs the socket paths it serves once at start (`serving sockets`). A
process with no role list also says there that `/feed` is relayed to its Sync child and the
live sockets to its machine child.

Saved data reaches a client app on `/feed` only, from a Sync process; no process that writes
serves it (POD-7769). A write in any process (a command, a background job, a machine report)
reaches client apps through the database: the Sync process follows the log, woken by the
workspace's wake-up signal and a poll.

A browser holds one `/feed` socket per signed-in person, however many tabs are open (POD-7889):
one tab leads and passes what it receives to the others; each tab keeps its own `/client`. When
the leading tab closes, another takes over. A page served over plain HTTP from an address other
than `localhost` has no Web Locks, so there every tab opens its own `/feed`.

### What a hosted deployment changes for the Sync process (POD-7766)

Until POD-7766 the role `sync` named what `machine` names now. A deployment that
named `sync` must change, or the process refuses to start:

- every role list that says `sync` with another role says `machine` instead
  (`api,sync` becomes `api,machine`);
- a pool of processes with `sync` alone is added, behind a path rule that sends
  `/feed` to it;
- `/feed` joins the paths the edge forwards to the backend and the workspace
  router (it carries the same workspace selector as `/client`).
- Without `worker`, the maintenance channel answers 404 and no background loop
  starts. Job rows (effects, operations, deliveries) wait for a process that
  runs it.

### The Sync child of a self-hosted server (POD-7767)

A server with **no role list** (every self-hosted install) starts ONE Sync process as its
child and serves `/feed` on its own port by relaying each socket to it. There is no setting
that turns the child off and no Sync inside the main process: every deployment runs the same
Sync process. A process with an explicit role list starts none (a hosted deployment runs a
`sync` pool instead, which client apps reach directly).

- **The child** is the same program: the compiled binary re-runs itself with
  `PODIUM_SYNC_CHILD=1` and the argument `sync-process` (a source checkout runs
  `scripts/cli.ts` the same way). It opens the database read only, migrates nothing, and is told
  the served effect kinds in `PODIUM_SYNC_CHILD_EFFECT_KINDS`.
- **Its socket.** It listens on a private Unix socket only, `<database folder>/sync/<database
  name>.sock` (for example `~/.podium/sync/podium.db.sock`): the folder is mode 0700 and the
  socket 0600, and a file left by an earlier run is removed at start. A path too long for the
  platform, or a Postgres database, puts the socket in an owner-only folder
  `podium-sync-<uid>` under the system temp folder. On Windows the child listens on loopback
  TCP on a port the operating system picks and refuses every request without the secret of
  that start, which only the main process knows (`PODIUM_SYNC_CHILD_SECRET`).
- **One public port.** The child never listens on a network port. `/feed` arrives at the main
  listener like `/client`, so nothing changes in the install, the reverse-proxy examples or the
  firewall notes: forward the one port as before.
- **The relay.** For `/feed` the main process opens a socket to the child first, with the
  client app's sign-in headers and the connection facts it worked out itself (the client's
  address, whether the connection is secure, whether it comes from this machine; a client app
  cannot set these). The child admits it with the same checks as a hosted Sync process, and only
  then is the client app's socket accepted; a refusal reaches the client app with the child's
  own status and body. Frames pass unread in both directions, compressed on the client app's
  side only. A client app that stops reading is disconnected when 8 MiB wait for it.
- **Supervision.** As for the background worker: a crash or a missed heartbeat (30 s) restarts
  the child with backoff (0, 1, 3, 10, 30 s); while it is not ready `/feed` answers 503
  `server_not_ready` and every other path answers normally; when it dies every relayed socket
  is closed with 1012 ("service restart") and client apps reconnect with their cursor. The
  child exits by itself as soon as the main process is gone. `/version` shows it under
  `components.sync` with its state, readiness and restart count.
- **Stop and update.** A stop closes the relayed sockets, then stops the child (bounded, then
  killed). `podium update` restarts the service: the new main process starts the new child and
  removes the old socket file. Nothing else changes in an update or a rollback.

### The machine child of a self-hosted server (POD-8168)

A server with **no role list** (every self-hosted install, all-in-one and the desktop app
included) runs its `machine` role in ONE child process, as a hosted deployment runs it in a
pool of its own. The person still starts one `podium server` on one port, with one service unit
and one logs folder; each child's log lines name its role. A crash of the machine child does
not take sign-in or the web app down. A process with an explicit role list starts none.

- **The processes.** The parent (`api` and `worker`) owns the port and starts three children:
  the Sync child, the machine child and the background worker. It migrates the database first,
  then starts them, and reports itself ready once the machine child is.
- **The child** is the same program: the compiled binary re-runs itself with
  `PODIUM_MACHINE_CHILD=1` and the argument `machine-process` (a source checkout runs
  `scripts/cli.ts` the same way). It opens the same database and state folder (on SQLite as a
  second writer of the file) and holds every live part: the session registry, the daemon links,
  the client sockets, the update rollout and its operations engine, the telemetry emitter.
- **Its socket** is the Sync child's kind: `<database folder>/machine/<database name>.sock`
  (mode 0700 folder, 0600 socket), or loopback TCP with a secret of that start on Windows
  (`PODIUM_MACHINE_CHILD_SECRET`). It never listens on a network port.
- **The relay.** The parent passes `/client`, `/daemon`, `/machine` and `/desktop-stream/` to
  the child as it passes `/feed` to the Sync child: the child admits each socket (sign-in,
  origin, the same-machine rule) on the connection facts the parent relays, and frames pass
  unread. A client app that stops reading holds the child's sends: the parent tells the child
  how many bytes wait on the client app's side, and the child's own limits apply to that count
  as to a socket of its own. The procedures that need the update rollout or the emitter
  (`updates.*`, `operations.*`, `telemetry.preview`, `telemetry.recordGithubStar`, `logs.crash`)
  are passed to the child one call at a time; every other request is the parent's.
- **The all-in-one daemon** stays in the CLI process and links to the machine child over
  `/daemon` through the parent's port, as an installed daemon does.
- **Supervision** as for the Sync child: a crash or a missed heartbeat restarts the child with
  backoff (0, 1, 3, 10, 30 s). Meanwhile `/health`, sign-in, the web app and tRPC answer as
  usual; the relayed sockets close with 1012 and client apps reconnect; the procedures above
  answer 503 until it is back. `/version` shows it under `components.machine`. It exits by
  itself as soon as the parent is gone.
- **Stop and update.** A stop accepts nothing new, closes the relayed sockets with 1001 (going
  away), stops the machine child, then the others. An update is driven by the operations engine
  in the machine child, but replaces the parent and every child: the child asks the parent,
  which asks its own supervisor to hand over; the new machine child picks the operation up from
  its rows.

### Background jobs and the background worker child

Background jobs (POD-7291) are rows in the `jobs` table. Only dedicated background workers
claim them, including the `identity` lane when configured with a separate identity database.

- A **worker-only** process (`--roles worker`) runs it itself.
- A server with **no role list** (every self-hosted install) starts ONE child process, the
  *background worker*, and runs the jobs there, so a job that computes never delays a request.
  The server supervises it: a crash or a missed heartbeat (30 s) restarts it with backoff
  (0, 1, 3, 10, 30 s), `/version` shows its state under `components.backgroundWorker`, and a
  stop asks it to hand its jobs back (at once, unless `PODIUM_WORKER_STOP_GRACE_MS` is set; see
  [Stopping a pool process](#stopping-a-pool-process)) and kills it if it has not exited 3.5 s
  after that grace. The child exits by itself
  as soon as its parent is gone, without writing anything; a job it held is retaken after its
  hold runs out. On SQLite the child is a second writer of the same file.
- A process with an **explicit role list** that is not worker-only starts no child and runs no
  lane `worker`. A hosted deployment therefore needs at least one worker-only process.

The child is the same program: the compiled binary re-runs itself with
`PODIUM_BACKGROUND_WORKER=1` and the argument `background-worker` (the desktop app's sidecar is
that binary), and a source checkout runs `scripts/cli.ts` the same way.
`PODIUM_JOB_POLL_MS` sets how often a process scans for due jobs when no wake-up arrives
(default 3000). `PODIUM_JOB_HELD_CONCURRENCY` caps the runs of held job kinds (requests waiting for an external service) a worker keeps at once (default 256). They do not take the four slots of
ordinary jobs, and one statement per tick renews all of them.

### Stopping a pool process

A rolling deploy stops each process of a pool with SIGTERM. Each kind of process lets the work it
is doing finish within a bound of its own (POD-8483):

| Variable | Default | What the stop does |
|---|---|---|
| `PODIUM_API_STOP_GRACE_MS` | `20000` | `api`: every new request, `/version` included, is answered 503 at once (`/ready` too); the requests in flight finish, for up to this long; then the remaining connections are closed. A long poll still open then is cut and repeated by its client. |
| `PODIUM_SYNC_STOP_WINDOW_MS` | `10000` | `sync`: `/ready`, `/health` and `/feed` answer 503 at once; the feed sockets open then are closed with 1012 (service restart) in batches spread evenly over this window, at most one batch every 100 ms. A client app redials after a random delay of 0 to 2 s and resumes by its position on another Sync process. |
| `PODIUM_WORKER_STOP_GRACE_MS` | `20000` | background worker: it claims no job; the runs in flight finish, for up to this long; then the rest are aborted, get 250 ms to stop where they are, and their rows are handed back in one statement, due at once for another worker. A kind marked `keepHoldAtStop` keeps its hold, as after a crash. |

The defaults apply to a pool process: a process with a role list (`PODIUM_SERVER_ROLES`), and a
Sync process on a public listener. A self-hosted server with no role list, its Sync child and its
background worker child stop at once (a grace of 0), as before: `podium update` stops the old
server with SIGTERM and kills it three seconds later. Each value is a whole number of
milliseconds from 0 to 300000; another value refuses the start.

The deployment's kill timeout after SIGTERM must cover the grace and the close that follows it
(closing the store, a few seconds): at least 25 s for `api` and `worker` and 15 s for `sync` with
the defaults. A hosted entry that races the close against a timeout of its own must allow as
much.

Every process still builds the in-memory service graph over its store, with that
graph's own housekeeping timers (session residency),
and every process measures its own
event loop. Those belong to the process, not to a role, until the stateless Core
(POD-6954 design 4.2) removes the graph.

Like `PODIUM_LOOP_PROFILE`, this is not a layered key, and unlike it there is no
`config.json` layer: a role belongs to one process, and every process of an
instance reads the same file. The handle `startServer` returns reports `roles`
and, through `started()`, the name of each listener and loop as it starts.

## `PODIUM_OPERATOR_TOKENS` — named hosted operators

On a hosted process, set `PODIUM_OPERATOR_TOKENS` to a JSON object mapping operator ids to
distinct random tokens, each at least 32 characters. Ids contain letters, digits, dots,
underscores and hyphens, start with a letter or digit, and are at most 128 characters; at most
32 operators are admitted. For example, `{"operator_one":"<random token of at least 32 characters>"}`.
Malformed configuration refuses startup without printing credentials. Distribute one token per
operator and remove its entry to revoke it. Configure the same map on every serving process.

Requests use `Authorization: Bearer <token>`, compared in constant time. Unknown credentials,
a workspace member's sign-in included, get `401`. The matched id supplies `operator:<id>` in
suspension, deletion and drain lifecycle events and break-glass support records; a request
body cannot supply a different operator. The old shared `PODIUM_OPERATOR_TOKEN` still permits
diagnostic GETs, but every mutation answers `403 operator_identity_required`; configure named
tokens before changing or draining workspaces.

The routes include:

- `GET /operator/workspaces`: per workspace this process holds or worked for, its client
  sockets, daemon links, holds by reason, sessions held in memory, load duration, statements in
  the last minute, and per entry point (requests, socket frames, job runs) how many settled and
  their summed wall time. Each workspace's `pipe.inFlight` counts current calls on the internal
  listener and `pipe.busy` counts refusals at either limit since the process began tracking that
  workspace's activity. Dropping the workspace clears the refusal count.
  The process also reports event-loop delay when its loop accounting
  runs (`PODIUM_LOOP_PROFILE` at `accounting` or above). No CPU and no memory figure.
- `POST /operator/workspaces/<id>/drain`: drains the workspace from this process (reason
  `moved`: its sockets close with 4503); its next connection loads it again.

They answer for the process that receives them, so reach each process on its own address
inside the private network, never through the front (Caddy), which answers them 404 and whose
requests every process refuses.
A self-hosted server, or a hosted one without any operator credential, does not register them. The same
request, frame, job and statement figures go to the log as one line per active workspace and interval (`workspace activity`,
namespace `server:workspace-activity`, 60 seconds): written by the workspace's first request,
frame or job run after its interval ran out, and when it leaves the process, so no timer runs and
an idle workspace writes nothing. They are not in the perf feed and not on `/version`.

The Postgres audit migration protects settings and lifecycle history with engine triggers,
including against `pg_write_all_data`. Direct updates, lifecycle deletes and truncation fail
with `insufficient_privilege`. Settings retention runs through
`public.podium_prune_settings_audit_events(text, timestamptz, integer)` (expired rows only,
400 days, batches up to 5,000); workspace purge uses
`public.podium_purge_settings_audit_events(text)` only after deletion starts. Their fixed
search path and qualified tables prevent shadowing; only owners and `pg_write_all_data` can
execute them. A custom writer role needs explicit `GRANT EXECUTE` on those functions. Keep
the app role separate from the table owner/migration role. Deploy the new server with this
migration: older retention/purge workers receive permission failures and must retry on the
updated build. The frozen Postgres baseline stays unchanged.

## `PODIUM_WRITE_BUDGET_MS` — hosted Postgres writes

The hosted server allows a write transaction 10,000 ms by default. Set this environment
variable to a whole number of milliseconds from 1 to 2,147,483,647 before opening the pool.
The budget starts at `BEGIN`, includes the workspace lock and covers all statements in the
transaction. When a write times out, the error names its operation and workspace. Background
jobs should limit each transaction with `maxItems`. A workspace import commits each rows
part and its progress together, with a budget of at least 60 seconds. The lock timeout
stays unchanged.

The default ten-connection pool gives five slots to ordinary writers, one to a workspace
waiting at least one second, and four to readers. Each workspace can hold one write slot.
Migration connections have their own settings. Self-hosted Postgres keeps its 60-second
idle timeout and five writer slots. SQLite ignores this setting.

## `PODIUM_DATABASE_QUERY_TAGS` — which workspace and route a statement is for

Environment only, read once when a Postgres pool opens; SQLite never tags. Unset or `0`: no
tags (the default; self-hosted). `1` (hosted sets it):

- every statement the server sends for a caller ends with a SQLCommenter comment naming the
  process role and the route, before any trailing semicolon, so the database console (PlanetScale
  Insights, `pg_stat_activity`) can group load by them:
  `SELECT … /*role='api',route='trpc.issues.list'*/`;
- every transaction names its workspace in `application_name` (`podium:<workspace id>`), set
  with `set_config(…, true)` beside its `BEGIN`, so it ends with the transaction.

`text-workspace` puts the workspace in the comment instead. It is kept only to repeat the
measurement that rejected it (POD-8545): postgres.js prepares one statement per distinct text per
connection, so a workspace in the text multiplies each connection's prepared statements by the
workspaces it serves. Any other value refuses the boot. The format, the routes and the numbers
are in [server-data.md § Statement tags](agents/server-data.md#statement-tags).

## Forced settings in the UI

`setup.provenance` reports, for every layered key, which layer answered and — when
it was the environment — which variable. The web reads it once through
`useForcedSetting(key)`; a forced control renders **disabled** with:

> `<PODIUM_X>` is set in this deployment's environment and overrides this setting.

It never hides the value: the operator still needs to see what the deployment
chose. It removes only the affordance to change it. An absent or failed
provenance read means **not forced** — "the environment might be holding this" is
not a reason to take an affordance away — so an older server changes nothing.

The setup wizard skips a step the environment has already answered rather than
drawing a dead control on the one screen a first-time operator has no context to
interpret.

## `/health` and `/ready`

Every process, including Sync and worker-only processes, answers `GET /ready` without a
workspace selector. It returns 200 with `{"ready":true}` after the store opens, the Postgres
migration ledger check passes (or SQLite migrations finish), and the workspace wake-up listener
is connected or its polling fallback is enabled. Otherwise it returns 503 with
`{"ready":false,"reason":"store"}`, `"ledger"` or `"wake-up"`. Shutdown changes the answer
immediately to 503 with `{"ready":false,"reason":"stopping"}`, while the listener remains open.
Readiness responses are not cached and never wait for release feeds or setup completion.

On hosted servers, `GET /health` is liveness: 200 plain text `ok` as soon as the process listens,
including while release targets are unresolved. On self-hosted servers it retains the packaged
restart gate: 503 `resolving update targets` until the boot resolution finishes, then 200 `ok`.
Sync retains its JSON liveness answer, `{"ok":true,"role":"sync"}`; while it stops it answers 503
with `{"ok":false,"role":"sync","stopping":true}`. Routers and rolling deploys
should use `/ready` to decide whether a process may receive traffic. See
[hosted process readiness](cloud/process-readiness.md) for the hosted update and recovery rules.

## `/readiness`

Answers **503 while the data plane is blocked**, and 200 once it is available.
The body is unchanged in both cases. A platform health check reads the status
code and nothing else, so 200 with a body saying `dataPlane: "blocked"` told
every orchestrator that an instance which could not serve any work was healthy.

Clients that read this route parse the body on 503 as well as 200.

## The headless boot profile

An instance boots to a serving state from environment variables alone, against an
empty state directory, with no interactive setup and no pre-seeded `config.json`:

```sh
PODIUM_MODE=server
PODIUM_STATE_DIR=/data
PODIUM_HOST=0.0.0.0
PODIUM_PORT=8080
PODIUM_PUBLIC_URL=https://api.example.com
PODIUM_APP_URL=https://app.example.com
PODIUM_TRUSTED_PROXY_HOPS=1
PODIUM_PASSWORD=<secret>          # one-shot first-admin seed
PODIUM_ALLOWED_ORIGINS=https://app.example.com
PODIUM_UPDATE_SCOPE=fleet-only    # CI deploys the server
PODIUM_UPDATE_CHANNEL=stable      # locks the fleet default
PODIUM_TRANSCRIPT_LAKE=off
PODIUM_CONNECT=off
PODIUM_TELEMETRY=off
```

`apps/server/src/headless-boot.integration.test.ts` runs exactly this shape and
asserts that `/readiness` reports `dataPlane: "available"`, `/setup/config`
reports `needsSetup: false`, and no `config.json` is written.


### Cloud authentication

`PODIUM_AUTH_MODE=cloud` overrides `auth.mode` in the file and requires authentication even when `auth.openMode` is true or no local credentials exist. The default is `local`. `auth.openMode` resolves a file override above the instance settings choice; there is no environment override for it.

`PODIUM_AUTH_SIGN_IN_URL` overrides `auth.signInUrl`. Both accept an absolute HTTPS URL, or HTTP on loopback for development, without embedded credentials. Invalid environment values fail server startup; invalid file values fail config-schema validation. `/auth/status` advertises the resolved destination to the cloud login gate; when unset the gate uses same-origin `/account/sign-in`. Existing destination query parameters and fragments are preserved, and `returnTo` is set to the current workspace path including query and fragment, matching the hosted account routes.
