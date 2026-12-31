# Data, upgrades, and backups

Where Podium keeps your data, what `podium update` does, and what happens to the
database when a new version starts.

## Where your data lives

Podium keeps all of its state in one directory: **`~/.podium`** by default, or
`$PODIUM_STATE_DIR` if set. Everything below is relative to that directory.

| Path | What it is |
|---|---|
| `podium.db` | The SQLite database (WAL mode — `podium.db-wal` / `podium.db-shm` sidecars appear alongside it). Sessions, repos, issues, conversations, machines, settings — all server state. |
| `wake-up/`, `sync/`, `machine/` | Owner-only (0700) folders of local sockets beside the database: `wake-up/podium.db.sock` wakes the server's processes after a commit, `sync/podium.db.sock` is the private socket of the server's Sync child, which the server relays `/feed` to (see [configuration](configuration.md#the-sync-child-of-a-self-hosted-server-pod-7767)), and `machine/podium.db.sock` its machine child's, which it relays the live sockets to (see [configuration](configuration.md#the-machine-child-of-a-self-hosted-server-pod-8168)). Recreated at every start; nothing to back up. |
| `config.json` | Install config: deployment mode (`all-in-one` / `daemon` / `client` / `server`), port, server URL, update channel, persistence choice, upstream hub sync. |
| `run/` | The run registry — one pidfile per role (`server.pid`, `daemon.pid`, …) recording pid, port, launch mode, and start time, so `podium status` / `podium stop` can find and manage running components. |
| `logs/` | stdout/stderr of components launched in detached mode. |
| `daemon.json` | The daemon's stable machine identity (a UUID minted once) plus its pairing token, for daemons joined to a remote server. |
| `daemon.secret` | Owner-only (0600) shared secret that lets the same-host `podium-daemon` process authenticate to `podium-server` without pairing. Don't delete it while a daemon is running. |
| `bin/` | `cloudflared`, when Podium downloaded it for a Cloudflare tunnel. An `abduco` or `podium-host` here was unpacked by an older version; nothing current uses it. Sessions run on podium-host, which ships beside the `podium` CLI in the installed bundle, and sessions an older release started on abduco are adopted by a client built into Podium. |
| `hooks/` | Per-session hook plumbing the daemon injects into agent CLIs. |
| `runtime/daemon.db` | The daemon's own SQLite database, on every machine that runs a daemon. Holds the reports waiting for the server's confirmation. See [The daemon's database](#the-daemons-database). |
| `uploads/` | Files you attach/upload into sessions, grouped per session id. |

Outside the state directory: the vault key file, `~/.config/podium/vault-<instance>.key`
by default (see [The vault key](#the-vault-key)).

The agent CLIs themselves (Claude Code, Codex, …) keep their own state in their own
homes (`~/.claude`, `~/.codex`, …) — Podium observes those but does not own them.

Backing up `~/.podium` (ideally with the server stopped, or at least including the
`-wal` sidecar) captures a complete Podium installation, except for the vault key
below, which is kept outside it on purpose.

### The vault key

The API keys, tokens and other secrets Podium stores (provider keys and the Linear key) are encrypted in `podium.db`, and so are the server's own secrets: the
installation's identity key, the key that signs this server's daemon updates, the sign-in
signing secret, the key of session tool tokens and the key of secret fingerprints. The key that opens them is
**not** in the state directory. It is a file:

`$PODIUM_VAULT_KEY_FILE`, else `$XDG_CONFIG_HOME/podium/vault-<instance>.key`, else
`~/.config/podium/vault-<instance>.key` (`<instance>` is `default` unless you run a
named instance).

The server creates it the first time it stores a secret, readable only by its
owner (mode `0600`, in a `0700` directory when it creates the directory). A copy
of the database or of the state directory therefore opens nothing without it.
Keys that were stored before the vault existed are moved into it automatically
at start. Each old plain copy is then destroyed, but only once the key has been read
back from the vault: it is overwritten, the database is compacted so no deleted copy
stays in unused space, and the same keys are removed from the snapshots Podium keeps
next to the database (`podium.db.backup-v*`). A key whose move could not be confirmed
(for example because the vault key file was missing at that start) stays where it was,
is named in the server log, and is tried again at the next start.

Automatic plaintext migration applies to self-hosted upgrades. Hosted servers require
vault envelopes for workspace and installation secrets. A plaintext or malformed row
is refused on read and left untouched by the sealing job, which logs its key name
without the value. A new hosted installation's identity key is sealed from its first write.

New workspace data-key wraps and sealed payloads authenticate the workspace id as
well as the secret's row identity. Copying both a wrapped key and a sealed row to
another workspace cannot open them. The formats carry a v2 marker in the existing
encoded fields; no schema migration is required. Install secrets keep their separate,
workspace-independent format.

The recurring `vault.rewrap` job upgrades legacy workspace wraps even when the outside
key has not changed. It preserves the data key and sealed secret bytes. Legacy payloads
remain readable until replaced by a new seal; they do not gain payload binding merely
from rewrapping the key. A v2 authentication failure never retries the legacy format.
Upgrade every API, machine, worker and Sync process together: older binaries cannot
read workspace wraps or payloads written in the new format, including wraps upgraded
by the worker. Restoring an older binary therefore requires a compatible database backup.

What this does not reach:

- **Backups made before the upgrade still hold the keys in plain text.** That includes
  copies of the state directory you made yourself and any machine backups. Podium cannot
  clean them.
- **Restoring one of Podium's snapshots with the previous version means adding the keys
  again** (provider keys, the Linear key): the snapshots no
  longer hold them, and the previous version cannot read the vault.
- **If an old backup cannot be trusted** (lost, shared, kept somewhere others can read),
  replace the key at its provider: revoke it there, create a new one, and add the new
  one to Podium. Deleting the backup does not undo a copy someone already has.

**Back the key file up separately from the state directory, and every time you back up
the database.** A backup that holds both is as sensitive as the keys themselves. A
database backup without its key file cannot be used on its own: losing the key file
loses the installation's identity and its update signing key, not only the stored
credentials.

#### Outside key rotation

Keep all key material in the secret manager or owner-only key files. Use
independently generated keys for each environment. The existing base64 file
continues to work; rotation uses the same path with JSON
`{"current":"<base64 B>","previous":["<base64 A>"]}`. The current key wraps
new data keys; the stored outside key id chooses the key for reads. The id is
`file:` followed by the first 16 hex characters of SHA-256 of the decoded key.
It is safe to record ids and row counts; never record key values.

Finish each rollout on every API, machine and worker process before the
next step. Hosted Sync stays keyless. Processes that open a vault read their key
files at startup; replace mounted files atomically and restart or roll the
processes after each change.

1. Deploy key-ring-aware code everywhere with the existing base64 key A.
2. Expand acceptance: provision `current` A with B in `previous`, and roll every
   process. New wraps still use A while every reader learns B.
3. Switch wrapping: provision `current` B with A in `previous`, and roll every
   process. Keep both keys accepted until this rollout has finished everywhere.
4. Let the worker's `vault.rewrap` job finish its sweep. It updates only the
   outside wrap of `vault_key` and `install_vault_key`; sealed secrets and their
   data keys stay unchanged. Pages are resumable and safe to repeat. A failed
   unwrap leaves that row untouched and the job retries; restore a missing
   previous key before continuing. Check the job diagnostics for failures.
5. On the primary database, read `key_id` and counts from **both** tables and
   verify every row names B's id. For example:

   ```sql
   SELECT 'workspace' AS scope, key_id, count(*) AS keys
   FROM vault_key GROUP BY key_id
   UNION ALL
   SELECT 'install' AS scope, key_id, count(*) AS keys
   FROM install_vault_key GROUP BY key_id;
   ```

   Also verify every writer and reader has finished step 3. Old writers can
   reintroduce A wraps until then; the recurring sweep catches them. Exercise a
   stored credential and an install secret after the rollout. A healthy replica
   alone does not establish that the fleet is ready.
6. Remove A from the live key ring, roll every process again, and repeat the
   reads and the operation checks with B alone.

Keep both keys in the live ring during a rollback. Code from before key-ring
support cannot read the JSON file. To switch wrapping back, first make sure
every process accepts both keys, then use A as current and let the job rewrap
again before retiring B. Retain the keys needed for retained database backups
in offline escrow until those backups expire or are separately rewrapped.
Removing A from live processes does not revoke a copy of A paired with an old
database backup. Losing all copies of a required outside key cannot be repaired
by rewrapping or by resetting the workspace vault.

#### Moving and restoring the server

**Moving the server.** Podium's own server transfer moves the key for you. It
copies the database to the new machine, then hands the vault's key over in the
final step, the one that makes the new machine the server. The key travels in that
message only, never as a file in the copied package, and the new machine writes it
into the database wrapped by its own key file (created there with mode `0600` if
it has none). Before the old server gives up its role, the new machine proves that
it can open the vault. If it cannot, the transfer stops: the old server stays the
server and keeps its key, and the new machine removes what it received. When the
transfer completes, the old server deletes its own key file, so it keeps no way
into the vault. If that file cannot be deleted (a mounted secret, say), the
transfer still completes and reports the file; delete it yourself. A transfer to a
machine whose connection to the server is not encrypted (plain `ws` to another
computer, outside a network declared trusted) is refused before anything is
copied, and so is a transfer to a machine running a Podium too old to take the key.

Machines that are online are told the new address during the transfer. A machine that was
offline finds the new server on its own when it comes back, in one of two ways. The first
to answer wins, and both save the address in the same way:

- **Through the old address.** Before the switch the old server signs the new address with
  its update key. The old computer then answers a machine that asks for the server at the
  old address and port with that statement (`serverMovedTo` in `config.json`). The machine
  checks the statement against the key it pinned when it joined, proves its own credential at
  the new server, and only then saves the address. Plain `http` addresses work, as for any
  server of your own. The old computer must stay on, with Podium running, until every
  machine has followed. If the server moves again, a machine follows each old address in turn.
- **Through Podium Connect**, when it is on and the new address uses `https`.

The old computer answers only machines this way; browsers and apps get no answer there. It
stops when the server moves back to it. A machine needs this release before the transfer to
use the old address. If neither way works, run `podium set-server <address>` on the machine
and restart Podium there.

**A move that 0.4.0 left behind.** The first start after an update from 0.4.0 reads the record
of its last server move once. A move that was canceled or had finished changes nothing. One
that stopped before the switch is ended, and the server goes on here; start the move again. If
0.4.0 stopped during the switch itself, only the new computer knows whether it took over: this
server then stays paused, its database untouched, and its address shows a page that says so.
Run `podium move-recover` on this computer. If your workspace is served at the new address, it
finishes the move and makes this computer one of the new server's machines. If not, it changes
nothing and tells you how to keep the server here (`podium move-recover --stay-here`). Do that
only when Podium will not run as the server on the other computer again.

**Moving the server to Podium Cloud.** As an administrator, open the move link from
Podium on your own server (`/settings/machines?move=cloud`). If the server already holds
an import grant, Settings → Machines → **Move server** also offers Podium Cloud.
Paste the grant and API address from your Podium Cloud account page into the form. The grant is a secret: this
server keeps it sealed under its own key in the state directory, records only its
SHA-256 in the move's journal and operation, and deletes it when the move ends. The
move then:

1. checks that Podium Cloud answers, takes the grant, reads this server's schema
   level and has room for the workspace, and that every machine of the workspace can
   reach Podium Cloud and speaks a daemon wire version it accepts. Any refusal names
   the reason and stops the move; nothing has been frozen yet;
2. freezes the workspace here (sessions keep running; a machine holds its reports
   until the move ends and sends each once afterwards), writes the rows and manifest,
   and sends the package over HTTPS, reading file parts directly from storage. A move interrupted
   while sending picks up from the parts Podium Cloud already holds;
3. hands the vault's key over sealed to Podium Cloud's handover key, so only Podium
   Cloud can open it, and Podium Cloud checks it against the package before it
   accepts it;
4. asks Podium Cloud to finish the import. Until Podium Cloud says it has finished, the
   move can still stop: Podium Cloud drops what it received, the freeze lifts and this
   server serves the workspace as before. Once it has finished there is no way back;
   the confirmation phrase (`MOVE TO PODIUM CLOUD`) and the screen say so;
5. tells every machine Podium Cloud's address and the workspace's id there. Machines
   keep their ids and credentials. You become the workspace's owner on Podium Cloud;
   the other members get an invitation there.

The computer that was the server then stops serving the workspace and becomes an
ordinary machine of the hosted workspace: its daemon dials Podium Cloud. Its database
stays as it was, frozen, and its installation identity is dropped, so self-hosted-only
services (server updates, the installation signing key) stop. Its old web address
answers "This workspace moved to <address>" until you remove the install.

A browser that used the old address starts the website from its own saved copy. The old address
takes that copy back: it answers the website's service worker script with one that deletes the
copy and opens the page again. A phone's page then also shows the drafts and queued messages the
old server never got, to copy. An older phone page that is still open offers Refresh when it
comes back to the foreground, and Refresh opens the notice.

A machine that was offline during the move follows on its own through that address. Just before
the switch the server signs a statement with its update key: Podium Cloud's address, the
workspace's id there and the time. The move's journal holds it before the switch, and
`config.json` (`movedTo.statement`) holds it afterwards, so a crash in between loses nothing. The
old address adds it to its `410 workspace-moved` answer. The machine checks it against the update
key it pinned when it joined, proves its own credential at Podium Cloud, and only then writes the
new address, as an online machine does. The answer without a valid statement changes nothing. Both
of the machine's connections, the daemon's and its supervisor's, do this or pick up the address
the other one wrote. A machine below Podium Cloud's daemon wire floor takes the update Podium Cloud
sends it first and keeps the old address until the new version follows; a failed update is tried
again after an hour. Keep the old computer on until every machine has followed. A machine must run
this release before the move to follow. One on an older release, and one still offline from a move
made before this release, is pointed there by hand, as the runbook below describes.

A server that
stops partway through (a crash, a power cut) finishes or stops the move when it starts
again, with the same sealed grant.

The steps, the checks before a move, the measured times and what to do afterwards are in the
runbook, [operations/moving-to-hosted.md](operations/moving-to-hosted.md).

**Moving the server by hand.** Copy the state directory and the key file, and put
the key file at the path the new machine expects (above). Then delete the old
copy of the key file. A database that arrives without its key file starts locked,
as described next.

If the server starts without its key (a database restored on another machine, a
lost file), the start fails once the installation's identity key is sealed: the
error names the key file it expected and tells you to restore it from your backup.
No new key replaces the old one by itself. Put the file back and restart.

A database whose server secrets are not sealed yet (the first start after the upgrade
seals them in the background) still starts without the key: `podium vault status`
shows the vault as **locked** and names the path where it expects the file. Stored
credentials read "needs attention", the Linear integration acts as not configured,
and nothing new can be stored. `podium vault reset --confirm` (an admin only)
deletes the workspace's stored secrets so that they can be added again; it cannot
bring back the installation's identity key or its update signing key, and machines
and clients that trust this installation would have to be joined again.

## What `podium update` does

`podium update` self-updates a headless install (the desktop app uses Tauri's own
updater):

1. **Picks a channel.** `podium channel` shows or sets it — `stable` (default) follows
   the `latest` GitHub release; `edge` follows the rolling `edge` prerelease. The choice
   is stored as `updateChannel` in `config.json`.
2. **Fetches the channel's manifest** (`podium-update.json`) from GitHub Releases and
   compares its version against the installed bundle's `VERSION` file. Already up to
   date → no-op.
3. **Downloads the release tarball and verifies its Ed25519 signature** against the
   public key baked into the binary, *before* anything is extracted. A missing, wrong,
   or tampered signature aborts the update and leaves the install untouched.
4. **Swaps atomically.** The new bundle is staged in a sibling temp directory on the
   same filesystem, the old install is moved aside, and the new one is renamed into
   place — with rollback if the swap fails partway. A crash never leaves you without a
   working install.
5. **Asks you to restart.** The update replaces files on disk; the running server keeps
   running until restarted (`podium stop` then `podium`, or `systemctl --user restart
   podium-server podium-daemon` for systemd-supervised installs).

The package swap does not change the live database. A managed server update does create
a recovery snapshot beside it immediately before requesting the restart; the database
schema and data are only changed by the *new version starting up*, which is where
migrations come in.

## Client apps older than the server

A client app and the server speak a numbered wire. `/version` reports the server's window
(`wireVersion`, `minSupportedVersion`); a client app outside it is refused, not served data it
cannot read. Each socket upgrade (`/client`, `/feed`) names the app's wire, and the server
answers one outside its window with HTTP 426, whose body names the window it speaks
(`Upgrade Required: this server speaks wire 9 to 9`). A saved-data download over HTTP
(`/sync/bootstrap`, `/sync/delta`) names a wire in its first record, and an app on another
wire refuses it. Since wire 7 an app states its wire on each such request
(`Podium-Wire-Version`) and the answer is written in it; a request that states none comes
from a wire-6 app, and it and any other request outside the window are refused with 426.

Wire 9 (POD-9385) raised the floor to 9: a running session's agent state and last activity
come from the activity feed, no longer from the session record, so a wire-8 app cannot show
them. Daemon wire 7 reports that state in its new form. A 0.4.0 client app speaks wire 5 and a
0.4.0 daemon wire 3: the app is refused, the daemon is admitted so it can be updated.

Wire 8 (the transcript set, POD-7320) raised the floor to 8. A transcript item may be a
thought (role `thinking`), and later items of the set follow. A wire-7 app's parser
refuses an item it does not know, and no server translates the new items for it, so a
wire-7 app is refused and asked to update, as the list for wire 6 below describes.
Machines have a wire of their own: daemon wire 5 adds a required position (`offset`) to
each fragment of text in progress. The server still links a wire-3 or wire-4 daemon on a
self-hosted install so it can be sent its update; until it updates, the frames it sends in
the old shape are dropped. A hosted server links only the current daemon wire and answers
an older daemon with 426 and a link to the installer.
Daemon wire 6 (POD-9106) is the live directory: a daemon asks the server where its workspace
is live and dials that process with a short-lived connect token. A self-hosted server still
admits an older daemon's dial without a token, so its update reaches it, until 2027-06. A
hosted server tells such a daemon to update, and it is updated by hand (`podium update`).
From daemon wire 6 on, the directory also hands a daemon below the floor its update grant.

Wire 7 (POD-7979) kept the floor at 6. It added one refusal a wire-7 app can read: a catch-up
longer than the server's bound is refused as `gap-too-large`, and a wire-6 app is told
`compacted-or-unknown` for the same case. Both reload. Socket frames are the same on both
wires ([configuration.md](configuration.md#the-collapsed-delta--syncdeltacollapsescanbound)).

Wire 6 (POD-7769) raised the floor to 6: saved data reaches a client app on `/feed` only, a
connection of its own to the Sync process. A wire-5 app cannot be served, so:

- **The web app** updates with the server. The server serves the new bundle; an open tab whose
  socket is refused checks `/version` and reloads onto it.
- **The desktop app** carries its own web bundle. It shows "Update Podium to continue" until
  the desktop app is updated.
- **The phone app** shows "This app and server are running different builds. Update Podium on
  this device to continue." and stays refused until it is updated from its store.

A client app newer than its server says so instead ("Your server is running an older version
of Podium than this app"): update the server.

## Schema migrations on startup

When `podium-server` starts, it opens `podium.db` and runs a **versioned, forward-only
migration chain** before serving anything:

- Each migration is numbered, runs in its own transaction, and is recorded in the
  database's `schema_version`. Re-running is idempotent — already-applied versions are
  skipped, so a normal restart does nothing.
- **Downgrade protection:** a database whose schema version is *newer* than the running
  code refuses to open with a clear error, rather than corrupting newer data. If you
  roll a binary back past a schema change, restore the matching database backup (below)
  or move forward again.

### Updates that would land on the wrong side of that refusal

Downgrade protection stops a server from opening a database it does not understand —
but on a machine that has already been swapped, it stops it every time, and the thing
that would put the working version back is the server that will not start. So the
update path refuses **before** the swap instead.

A machine that holds a database converges only to a version that says it can open what
that database has already applied. Every published target declares the migrations its
build defines; a machine compares that list against its own migration ledger and
declines the move if anything is missing, reporting one of:

- `schema-advanced` — the target genuinely cannot open this database. It names the
  first migration it lacks.
- `schema-unknown` — the target does not declare its schema (every release published
  before this check existed) *and* is not a version this machine can prove is newer than
  the one it runs, so nothing can tell whether the move is safe.
- `schema-unreadable` — this machine's own ledger could not be read, so the same.

**Moving forward is never gated by a missing declaration.** An update to a provably newer
version cannot strand a database: the schema only ever advances through migrations the
new build itself carries, and releases are expand-only, so a newer build defines
everything an older one did. Only a step backwards — or between two labels with no
order at all, such as `dev+<sha>` — has to be proven.

In all three cases **nothing is fetched and nothing is swapped**: the machine stays on
the version that works and keeps running. A downgrade whose schema did *not* advance is
unaffected and still converges — that is the ordinary one-release rollback the
expand-and-contract policy below exists to keep cheap.

Going further back than that is not something Podium can do for you, and the refusal
says so: it needs a database restore by hand (see *Backups before migrations*), because
restoring silently would discard every write made since the schema advanced.

**The daemon's database is checked the same way.** Every machine that runs a daemon also holds
`runtime/daemon.db` (see [The daemon's database](#the-daemons-database)), so a remote worker
with no server database is gated too. A target declares the daemon chain separately, in
`schema.daemonMigrations` beside `schema.migrations`; the machine compares it with the daemon
database's ledger under the same three rules and the same forward rule, after the server
database's check and before anything is fetched or swapped. The refusals name "the daemon
database", and a `schema-advanced` one points at the daemon's own snapshot (below), not the
server's. A release published before the daemon chain was declared has no `daemonMigrations`:
moving forward to it is allowed; moving back to it is refused as `schema-unknown`. A machine
with no daemon database (a daemon that never started) is not checked for one.

### An update that fails after the swap

The new version has 90 seconds to prove that it works, and longer while a large migration is
visibly making progress. If it does not, the machine goes back to the version it had, on its own.
That only helps if the older version can still open this machine's databases, so:

- **The new daemon starts last.** Starting it ends the old daemon and migrates the daemon's
  database. On a machine without a server that waits until the server has accepted the new
  version's connection. On the machine that runs the server it waits until the new server is
  ready, or has migrated its own database. If the server refuses the new version, or is away for
  the whole time, the old daemon was never stopped and its database is as it was.
- **After a migration there is no way back.** The server and the daemon both record what an update
  applied in `<state>/runtime/machine-update-migrations/`, before the first statement and again
  after it. With a migration on record the machine stays on the new version and starts it again.
- **The machine reports what it has.** If it went back and the older daemon does not start within 90
  seconds, or refuses to, the update's message says so and why. A daemon or server that cannot start
  ends its process; the supervisor tries again after 1, 2, 4 seconds and so on, except when the
  database was written by a newer daemon, where only an update or a restore helps.

## Expand-and-contract policy

Releases use an **expand-and-contract** migration policy. Release N may add
tables, indexes, or columns that the older binary can ignore; a destructive
contract step ships no earlier than release N+1, after the old schema contract is
no longer needed.

This makes a one-release rollback a plain binary swap: the older binary ignores
columns it does not know, so rolling back the release needs no down migration and
no database work. **0.5.0 is an exception:** its migrations also drop tables and columns 0.4.0
uses, so going back needs the database backup ([Going back to 0.4.0](#going-back-to-040)). A destructive change is never hidden behind a pretend inverse;
the next release performs the contract step only after the compatibility window
has closed.

The `bun run audit:expand-only` gate enforces this policy against every generated
migration. It flags dropped tables or columns, renames, SQLite table rebuilds, and
`ADD COLUMN ... NOT NULL` without a default. If the gate reports a finding, split
the migration into an additive expand step and a later contract step. Its `--probe`
mode proves each check can fire before a clean result is trusted.

## The daemon's database

Every machine that runs a daemon keeps a second, smaller SQLite database of the daemon's own:
`runtime/daemon.db` below the state directory (`<state>/runtime/daemon.db`; with several
instances on one machine, each instance's own state directory). Only the daemon process writes
it. It is separate from `podium.db`: a remote worker holds one but no server database. The
daemon always opens it; it does not run without it (the `PODIUM_DAEMON_DB` switch of earlier
releases is gone).

### What it holds

- **`reports`: what waits for the server's confirmation.** Every runtime event the daemon
  promised to deliver, every queue-drain report, and later every other report a feature sends
  this way, in one send order. A report is stored before the call that made it returns and is
  removed when the server confirms it after its own commit; a daemon restart in between sends it
  again. A *value* (a state that replaces the previous one) keeps only its newest report waiting,
  so a long time offline does not pile up every intermediate state. There is no limit: reports
  collect until the disk is full, because running agents keep going while the machine is
  offline. When the disk is full, the write that failed is not stored, the daemon logs why
  (at most once a minute while it lasts), everything stored before stays intact, and it goes on
  as soon as there is room.
- **`delivery_records`: what the daemon knows about each message it types into an agent**
  (admitted, typing begun, its newest delivery outcome), so that after a restart it neither
  types a message twice nor loses its outcome. A record goes when the server confirms the
  message's final outcome.
- **`session_records`: small records per session**: what the daemon needs to pick a running
  agent engine up again after its own restart, the posture a session was started on, and the
  marker that a session needs a credential (never the credential itself). A record is written
  all or nothing; a kill of the daemon leaves the old record or the new one. Before this table
  each record was a file `<state>/<namespace>/<session>.json`. The first start with the table
  takes those files in, in one transaction, and then deletes them; a file that cannot be read is
  counted in the log and deleted too. If the transaction fails (a full disk), the files stay for
  the next start.
- **`item_positions`: the last chat message of each session the daemon handed over.** After a
  restart it reads the agent's own conversation file on from there, so what an agent wrote while
  no daemon ran still reaches its chat. Once per session it did not start, it also asks the
  server for the newest message it has and sends what comes after that one (`server_checked`): a
  daemon before 0.5.0 left no position, and what the server had refused counts as handed over
  too. Newer messages of that chat wait for the answer, at most 10 seconds.
- **`daemon_meta`**: the file's identity, and the marker `legacy_reports_imported` described
  next.

Before these tables existed the daemon kept the same reports in files in its runtime directory:
`runtime-event-outbox.json` with its journal `runtime-event-outbox.log`, and
`queue-drain-outbox.json`. The first start of a daemon with these tables reads those files with
the old reading code, stores everything they hold together with the marker in one transaction,
and then renames each file aside to `<name>.imported-<time>`. The files are not deleted. A crash
during that import leaves the files where they were and the next start imports again; a crash
after it renames them without importing twice. An old file that cannot be read stops the daemon,
as it stopped the older daemon, and stays in place. A machine that skipped releases imports the
same way.

### Going back to an older release

An older release does not define the migrations that created these tables, so the update check
refuses to move this machine back to it (`schema-advanced`; `schema-unknown` for a release from
before the daemon chain was declared), and an older daemon refuses to open the file. The way back is by hand: restore the daemon database snapshot taken before the
migration (below), and rename the old report files back from `<name>.imported-<time>` to
`<name>` (`runtime-event-outbox.json`, `runtime-event-outbox.log` and `queue-drain-outbox.json`;
any `.tmp` or `.log.next` file that was renamed with them too). The older daemon then finds what
was waiting at the moment of the update. **Reports written since the update are lost**: the
older daemon never sends them, and the server never hears of what they reported. The same holds
for delivery records written since; for a message that was admitted before the update and typed
after it, the older daemon finds no record of the typing and may type it again.
The per-session record files are not restored either, because they were deleted when they were
taken in. The older daemon cannot adopt an agent engine that was running across the update, so
it starts that engine again. A frameless relaunch runs on the default posture. A session that
ran on a Podium credential is not marked as waiting for one, so the older daemon may start its
process on the machine's own login until the server sends the credential again.

It is upgraded the way the server's database is:

- **A forward-only chain of migrations**, applied when the daemon starts, before it does
  anything else, all pending ones in one transaction. Each is recorded by name in the file's
  `__drizzle_migrations` table and never runs twice, so a restart with nothing pending changes
  nothing. The daemon logs one line naming the migrations it applied and how long they took,
  and a warning when that took more than 2 seconds: sessions keep running while the daemon is
  down, but nothing reaches them until it is back.
- **Refusal to open a newer database.** If the file has applied a migration the running daemon
  does not define, a newer daemon wrote it. The daemon refuses to open it, leaves it unchanged
  and ends with exit code 78, which its supervisor does not retry; the error names the file, the first migration it does not know and its own
  version. Install the newer daemon again (or a later one). A daemon cannot go back to an older
  version on the same database.
- **Out-of-order migrations** (one written on a branch that landed after a later-dated one) are
  named in a warning and applied, as on the server.
- **Expand and contract** applies to its chain too: `audit:expand-only` and
  `audit:migration-drift` check both chains.

- **A snapshot before every migration**, and a check before every update; see
  [The daemon database's snapshot](#the-daemon-databases-snapshot) and
  [Updates that would land on the wrong side of that refusal](#updates-that-would-land-on-the-wrong-side-of-that-refusal).

For authors: change `apps/daemon/src/db/schema.ts`, then `bun run migration:new --daemon <name>`;
`bun run migration:check` checks the daemon chain with the others. Programs other than the
daemon read the file's applied migrations read-only through `readDaemonAppliedMigrations`
(`@podium/runtime/migration-ledger`), which answers "no database" when there is none and creates
nothing.

### The daemon database's snapshot

A daemon that starts with migrations pending copies its database before it applies any of
them. A start with nothing pending takes no snapshot, and neither does the first start, which
creates the file. In order:

1. **Free space.** The disk must hold the database and its `-wal`/`-shm` files plus 10%. If it
   cannot, nothing is copied and nothing is migrated: the daemon stops with an error that says
   how much it needed and how much was free. Free space and start it again.
2. **Copy.** The write-ahead log is checkpointed into the file, and the file is copied to a
   temporary name ending in `.partial-<id>` (the log is copied too when a reader kept part of it
   from being checkpointed).
3. **Verify.** The copy is made a single file, must pass SQLite's quick check, and must hold
   exactly the migrations the database had before this start.
4. **Publish.** The copy is flushed to disk and renamed to
   `daemon.db.backup-drizzle-<applied-count>-<timestamp>` in the same `runtime` directory. A
   file with that name is always a complete, verified snapshot. If the copy or the check fails,
   the temporary file is removed (and the log says so), no migration is applied and the daemon
   stops.

The daemon keeps the newest **3** snapshots and removes older ones. A `.partial-` file left by
a crash is never removed by that cleanup; the daemon names it in a warning at every snapshot,
and you can delete it by hand.

#### Restoring a daemon database snapshot

A snapshot holds the database as the older daemon left it, so it opens with that older program.
Writes the newer daemon made after the snapshot are lost.

1. Stop Podium on that machine (`podium stop`, or stop its service).
2. Install the older version you are going back to.
3. In `<state>/runtime/`, move `daemon.db`, `daemon.db-wal` and `daemon.db-shm` aside (keep them
   until the older version runs).
4. Copy the snapshot you want (the newest `daemon.db.backup-drizzle-*` taken before the
   migration you are undoing) to `daemon.db`.
5. Start Podium. The older daemon opens the restored file; nothing is pending, so it migrates
   and snapshots nothing.

Updating forward again later migrates the restored file again, after a new snapshot.

## Snapshots before update migrations

The recovery point for a migration is the snapshot the **new** server takes when it starts
with migrations pending, before it applies any of them. Nothing else is writing at that
moment, so it checkpoints the WAL and copies the database file. The copy (and the seed copy
described below) is made by a short-lived child process: the server never opens the live
database files itself, because closing such a file would release the locks SQLite holds
on them, and another process could then delete the WAL under the running server. Every way of reaching a new
binary takes it: a managed update, a desktop update, a manual install or a source run. A
routine restart with no pending migrations does not.

When a managed update reaches its **server** step, the old server first checks that the
disk can hold the new server's snapshot (the database and its sidecars plus 10%). If it
cannot, the update fails there and the old server keeps running; nothing has stopped yet.
The new server repeats the same check before copying and refuses to migrate if the disk
filled in between.

If the release may migrate (it declares a migration this database has not applied, or
declares none) and the disk has the room the new server's upgrade check asks for (2.5
times the database), the old server then copies the database file to
`podium.db.backup-seed` while it still serves, and flushes it to disk. The copy stops,
and is removed, if free space falls below that while it runs. From then until the new
server boots, the seed takes the snapshot's space beside the database the old server is
still serving. The new server's snapshot starts from that file: it compares it with the
database block by block and rewrites only the blocks that changed since, so the snapshot
holds the same bytes a full copy would, but the server is not down for the whole copy.
The seed is never restored or listed as a snapshot. A missing seed (or one that is not a
plain file of its own) means a full copy; a damaged or stale one means more is rewritten.
A seed that no boot uses (a canceled update, a release with no migration) is removed.

On a retry after an interrupted migration, the server can reuse the previous snapshot
for the same migration count. It checkpoints the database and compares every byte with
the snapshot. If both files stand alone and match exactly, the upgrade needs only the
remaining 1.5 times the database size for rewriting tables. Otherwise it still requires
room for a fresh backup.

Snapshots use names such as `podium.db.backup-vdrizzle-<applied-count>-<timestamp>`; older
installations may also hold `podium.db.backup-vupdate-<from>-to-<target>-<timestamp>` files
from before this change. Podium writes the database and any present SQLite sidecars to
temporary `.partial-` names, fsyncs them, and atomically publishes the main snapshot name
last. If copying stops partway (including because the disk fills), no truncated file is
published under a restorable name and the migration does not run. A background check
verifies each snapshot after boot; a later schema-downgrade refusal names the newest
verified one.

When the migrations have succeeded, the new server removes one thing from the snapshot: the
update it was taken in, which was still running then, with what each machine reported in it. Without that, an older server that opens the
restored snapshot would take the update up again and list every machine as already on the new
version, and a later update would leave those machines out. Until the migrations have succeeded
the snapshot stays an exact copy. A server that is killed in between does it at its next start.

Podium keeps the newest **3 verified snapshots**. Cleanup runs after every successful
snapshot; it removes older snapshots only after they pass SQLite's integrity check.
Unreadable snapshots and `.partial-` files are preserved, do not count toward the
three, and are reported in the server log. A cleanup failure is also logged but does not
turn a successfully snapshotted update into a failed update.

To restore the path named by the update failure: stop Podium (`podium stop`), replace
`podium.db` with that snapshot, remove any stale `podium.db-wal` /
`podium.db-shm`, and start the matching older binary version again.

## Upgrading to 0.5.0

What to know before you update from 0.4.0 or 0.3.1. The way back is under
[Going back to 0.4.0](#going-back-to-040).

- **Coming from 0.3.1?** Signing in from another computer needs HTTPS now. Plain-HTTP addresses other than `localhost` stop working, so run `podium setup` on the server to choose Tailscale, Cloudflare Tunnel or your own proxy. Machines connected over plain `ws://` get no credentials, and are refused after February 2027. If your admin account has no email address, leave that field empty when signing in. If you go back, add your API keys again.
- **The first start takes longer** (about a minute for a 2 GB database on a small server with an SSD) and needs free disk of about 2.5× `podium.db`; with less, the update stops and 0.4.0 keeps running.
- **Back up `~/.config/podium/vault-default.key` with the database.** From now on the server does not start without it.
- **Update every app.** The website updates with the server. If the phone web app then says "Sync unreadable", reload the page once. Desktop and phone apps from 0.4.0 stop with "Update Podium" until they are updated. Machines on 0.3.1 or 0.4.0 stay connected and can be updated from the update panel.
- **Windows desktop app with its own server:** after "Restart Podium", quit the app once more and open it again. Only that start brings the server to 0.5.0. It usually takes a few seconds, on a slow computer minutes, and no window shows until it is done.
- **Update the server and its machines together**, with "Update now". A machine updated alone cannot be used until the server is on 0.5.0 too. A machine that was off is updated under Settings → Updates once it is back.
- **Let working agents finish first.** This update still interrupts headless Claude chats; later ones no longer do.
- **Leave machines switched on afterwards** until their older chats are copied to the server; a chat says so while messages are missing. The server's data folder grows, because it now holds your chats.
- **If you turned off "Keep a copy of every transcript on the server"**, older chats, long outputs and images stay on their machine and open only while it is online. The text of chats you run on 0.5.0 is always stored on the server, because Podium shows them from there.
- **Removed features' data.** Superagent chats are written to `~/.podium/removed-features/superagent/`, one Markdown file each. A file holds what the server had saved, often only your own messages, and names the agent's own history file on the machine, which has the full conversation. The Telegram bot token, its connected chats, the Shipping history and the records of epic integrations are deleted. Revoke the bot at Telegram, because old database backups can still hold its token. Tasks in the Shipping or Verifying stage move to Review and ask for you.
- **Idle headless chats now pause** like terminal sessions and wake with your next message. The limits are under Settings → Machines.
- **The server now runs as four processes**, still one service on one port. If you set `--roles` or `PODIUM_SERVER_ROLES`, a list that names `sync` with another role no longer starts; most installs set neither.

## Going back to 0.3.1

Everything you did on 0.4.0 is lost when you restore the pre-update database. These
commands are for a Linux headless install using the default instance; for a named
instance, use its command and state directory, and pass the same `--instance <id>`
to the installer.

1. Stop Podium: `podium stop`. If systemd supervises the install, stop its services
   with `systemctl --user stop podium-server podium-daemon`.
2. Select the completed `podium.db.backup-v*` snapshot taken just before the
   0.3.1 → 0.4.0 update. Do not use a `.partial-…` file or `podium.db.backup-seed`.
   If `sqlite3` is installed, check the selected file:
   `sqlite3 /path/to/snapshot 'PRAGMA integrity_check'` must print `ok`.
3. Restore that snapshot and remove stale SQLite sidecars. Replace the snapshot
   path below with the file selected in step 2:

   ```sh
   rollback_state_dir="${PODIUM_STATE_DIR:-$HOME/.podium}"
   cp -- /path/to/snapshot "$rollback_state_dir/podium.db"
   rm -f -- "$rollback_state_dir/podium.db-wal" "$rollback_state_dir/podium.db-shm"
   ```

4. Clear all three conversion markers so the next update converts attachments
   and transcripts that 0.3.1 writes after the restore:

   ```sh
   rm -f -- "$rollback_state_dir/artifact-key-conversion.done" \
     "$rollback_state_dir/pending-upload-records.done" \
     "$rollback_state_dir/lake-parts-conversion.done"
   ```

5. Install exactly 0.3.1 and start it:

   ```sh
   curl -fsSL https://podium.do/install.sh | sh -s -- --version 0.3.1
   podium --version
   podium
   ```

   The installer downloads the platform's headless bundle and its `.sig` from
   the [v0.3.1 release](https://github.com/madeinorbit/podium/releases/tag/v0.3.1),
   verifies the Ed25519 signature before extraction, and checks the bundle's
   version before replacing the install. Origin fallback uses the same tag.
   `PODIUM_VERSION=0.3.1` in the installer's environment also selects this release;
   `--version` takes precedence and accepts an optional `v` prefix. This selects
   the installed version only: `--channel` still chooses future updates and
   defaults to `stable`.
6. Add your provider keys, the Linear key again: the
   snapshot no longer holds them. Attachments you had not sent yet in a message
   box must be attached again.

Files outside the database survive a restore. When 0.4.0 gives an attachment
stored under a name with spaces or accents its encoded blob key, it adds that
key as a hard link and keeps the original name, so 0.3.1 still serves the file.

When you move or restore a server by hand, take the whole state directory, not only `podium.db`.
Chats that were quiet for a week are kept in files under `chat/`, which the database names. If one
of those files is missing or damaged, Podium starts as usual, that chat says where messages are
missing, and the server log names the file once (`a saved chat file cannot be read`). Put the file
back and the messages are shown again. While a restored older database is in use, the daily file
cleanup removes files that only the newer database names: copy the state directory first if you
may go back to the newer one.

Keep the transcript parts when rolling back. Removing `lake-parts-conversion.done`
allows the next 0.4.0 boot to convert the legacy transcript files that 0.3.1 wrote
in between. Repeating the conversion is safe: absent legacy files leave existing
parts untouched; present files replace their own parts byte for byte, remove
stale trailing parts, and are deleted only after read-back verification. A
completed pass writes the marker again.

## Going back to 0.4.0

You go back by restoring the copy of the database that 0.5.0 made before it changed anything.
**Everything done on 0.5.0 is lost**: tasks, messages, settings, sign-ins, and sessions started
since the update. The agents' own conversation files stay on their machines.

`podium update` and `podium channel` cannot do this. A 0.5.0 machine refuses 0.4.0 before it
downloads anything, and 0.4.0 refuses to open a 0.5.0 database.

These commands are for a Linux headless install using the default instance; for a named
instance, use its command and state directory, and pass the same `--instance <id>` to the
installer. Do not use them if you moved the server to another computer, or to Podium Cloud,
after the update: the backup then describes a server that is no longer here.

Do steps 1 to 7 on the server first. Then do steps 1 and 5 to 7 on every other machine that
ran 0.5.0. Use one shell for all steps, so that the two folders set in step 1 stay set.

1. Stop every open agent session (you can resume them afterwards), then stop Podium. `podium stop`
   may print several `Failed to stop` lines and `Command failed`; that is normal. What counts is
   `Podium is stopped` in `podium status`. Do not run the `podium doctor --fix` it suggests, that
   starts Podium again.

   ```sh
   state="${PODIUM_STATE_DIR:-$HOME/.podium}"
   aside="$state/from-0.5.0"
   podium stop
   podium status
   mkdir -p "$aside"
   ```

   If systemd supervises the install and something still runs, stop it with
   `systemctl --user stop podium`.
2. **Server only.** Find the backup that 0.5.0 made at its first start:

   ```sh
   ls -lt "$state"/podium.db.backup-v*
   ```

   Its name is `podium.db.backup-vdrizzle-<number>-<time>`, and its time is the time of the
   update. If you installed a test build or a later release as well, there is more than one:
   take the one made when 0.4.0 was replaced. Do not use a `.partial-…` file or
   `podium.db.backup-seed`. If `sqlite3` is installed, check the file:
   `sqlite3 /path/to/backup 'PRAGMA integrity_check'` must print `ok`.
3. **Server only.** Keep the 0.5.0 database aside, and put the backup in its place. This needs
   free disk of the size of the backup:

   ```sh
   mv -- "$state/podium.db" "$aside/"
   for file in "$state/podium.db-wal" "$state/podium.db-shm"; do
     [ ! -e "$file" ] || mv -- "$file" "$aside/"
   done
   cp -- /path/to/backup "$state/podium.db"
   ```

4. **Server only.** Move the record of an earlier server move aside, if there is one. 0.5.0 rewrote
   it in a format that keeps 0.4.0 from starting:

   ```sh
   [ ! -e "$state/.server-transfer/journal.json" ] ||
     mv -- "$state/.server-transfer/journal.json" "$aside/"
   ```

5. Move the 0.5.0 daemon database aside. 0.4.0 has no such database and ignores it, but a later
   update would find it and skip the reports 0.4.0 wrote in between. There is no backup of it to
   restore, because 0.5.0 created the file.

   ```sh
   for file in daemon.db daemon.db-wal daemon.db-shm; do
     [ ! -e "$state/runtime/$file" ] || mv -- "$state/runtime/$file" "$aside/"
   done
   ```

   Then give the reports that were waiting at the update their old names back. The restored
   server has not seen them, and 0.4.0 sends them again:

   ```sh
   for name in runtime-event-outbox.json runtime-event-outbox.log queue-drain-outbox.json; do
     for file in "$state/runtime/$name".imported-*; do
       [ ! -e "$file" ] || mv -- "$file" "$state/runtime/$name"
     done
   done
   ```

6. Install exactly 0.4.0. It must print `0.4.0` at the end:

   ```sh
   curl -fsSL https://podium.do/install.sh | setsid -w sh -s -- --version 0.4.0
   podium --version
   ```

   How `--version` works, and what the installer checks, is described under
   [Going back to 0.3.1](#going-back-to-031). The installer sets the update channel to stable; add
   `--channel edge` if you use the edge channel. Podium will offer 0.5.0 again. Download the
   installer again as shown, do not use an old copy: the current one also makes OpenCode
   conversations from 0.5.0's folder (`~/.local/share/podium-opencode`) available where 0.4.0
   looks for them.

   **Keep the `setsid -w`.** Without it the installer opens Podium's setup on every machine that is
   not the server ("What do you want this machine to do?"). If you see that question, press Ctrl+C:
   the new files are installed and the settings stay. Enter would make the machine a server of its
   own.
7. Start Podium: `podium`. A machine keeps its connection to the server; you do not join it
   again.

**A machine that is offline while you do this** still runs 0.5.0 when it comes back. It links to
the 0.4.0 server by itself and shows its version there, but the server refuses part of what it
reports. Do steps 1 and 5 to 7 on it then. Or leave it, if you will
update the server to 0.5.0 again soon.

**Apps.** The website goes back with the server; reload open tabs. The 0.5.0 desktop and phone
apps cannot use a 0.4.0 server and say that the server runs an older version. Install the
desktop app from the [v0.4.0 release](https://github.com/madeinorbit/podium/releases/tag/v0.4.0).
A phone app cannot go back; use Podium in the phone's browser until the server is updated again.

**What you have after that:**

- Your tasks, chats, credentials and members as they were at the update, with the Superagent
  chats, the Telegram bot and the Shipping records that 0.5.0 had removed. Stored keys open with
  the same vault key file: do not delete or replace `~/.config/podium/vault-default.key`.
- If you came from 0.3.1, use the same steps; you land on 0.4.0. That backup no longer holds your
  provider keys, Linear key and Telegram token: add them again.
- An agent that stayed open while you went back may stand still with an empty terminal. Stop it and
  resume it. It may then run with default permissions, and a message typed into it around the update
  may be typed again. A session started on 0.5.0 is
  unknown to 0.4.0 and is not shown; its process may still run, so end it on its machine.
- Attachments you had not sent yet in a message box must be attached again.
- If Podium in the phone's browser warns that offline changes may not survive, sign out and in there.
- Do **not** clear the three `*.done` markers named under
  [Going back to 0.3.1](#going-back-to-031): 0.4.0 uses the converted files.
- Files that 0.5.0 stored for chats (full command output, images, packed conversations) stay in
  the state directory, unused.

You can update to 0.5.0 again later. When you no longer need it, delete the `from-0.5.0` folder.

## Rehearse a candidate against real state

From the candidate checkout, install its own dependencies with `bun run setup:worktree`, then:

```bash
bun --conditions=@podium/source scripts/rehearse-upgrade.ts /absolute/path/to/real/state
# Optional second argument: a new, nonexistent directory for the retained copy.
# Real databases under load may need longer than the default 10-minute boot budget:
bun --conditions=@podium/source scripts/rehearse-upgrade.ts /absolute/path/to/real/state /tmp/my-upgrade --timeout-seconds 900
# If the source uses an outside key at a different location:
bun --conditions=@podium/source scripts/rehearse-upgrade.ts /absolute/path/to/real/state --vault-key-file /path/to/source-vault.key
```

The script reads `podium.db` through a read-only SQLite connection and uses
`VACUUM INTO` to create a consistent snapshot, including committed WAL pages. SQLite
writes the snapshot to disk with an 8 MiB page cache; the script never serializes the
database into RAM, checkpoints the source, or changes the running installation. It
copies no config, credential files, transcripts, symlinks or previous backups. The
copied database itself still contains private data. The copy gets a fresh local machine
identity and a fresh update-signing key solely for the isolated boot. This database-only
drill does not verify legacy identity-file import; the customer-upgrade fixtures do.

For a database with sealed secrets, the script also reads its outside vault key using
`--vault-key-file`, or the normal `PODIUM_VAULT_KEY_FILE` / XDG config resolution for the
source's instance. A retained rehearsal's `state/` uses the key under that rehearsal's
own config root automatically. The source key may be a single key or a rotating key ring;
it must exist with owner-only permissions. The script rewraps the snapshot's install and
workspace data keys under a fresh outside key in the new rehearsal's private config root.
It never copies or changes the source outside key, and wipes the temporary unwrapped data
keys. Sealed secret payloads are not decrypted or rewritten; workspace data keys keep their
workspace binding. Retain the rehearsal's config root with its `state/` to rehearse that copy again.

Before copying, the script requires free disk for three times the source's logical size
(snapshot, the candidate's pre-migration backup and growth) plus a 1 GiB live-state reserve.
Use a small representative real source when a large copy would crowd the live instance.

The copy has its own `PODIUM_STATE_DIR`, agent home, `XDG_RUNTIME_DIR`, cache and temporary
roots. A whitelisted child environment removes inherited session relays, supervisor credentials
and instance overrides. The server binds loopback on an ephemeral port with
`PODIUM_CONNECT=off`, `PODIUM_TELEMETRY=off` and `PODIUM_REHEARSAL=1`. No supervisor or daemon is launched.
Rehearsal instances set `PODIUM_DEVELOPMENT=1`.

**Loopback and a copied database alone are not isolation.** Copied sessions and issues still
point at real repositories: the 2026-09-18 rehearsal attempted `git worktree add` in one.
Rehearsal mode skips session restoration, queued-input wake, issue boot reconciliation,
janitor/reaper workers, messaging, source publishing,
update adoption and Connect publication. Session spawn and daemon startup refuse outright.
HTTP and WebSocket traffic other than `/health` and `/version` returns 503, preventing an
external daemon or client from activating copied sessions. Database migrations still run.
Never remove the flag or boot a supervisor/daemon against this copy.

The command checks health and the session-traffic fences, closes the server, and retains
`state/`, private `boot.log`, sanitized `boot-stages.json`, `result.json` and
`rehearsal.json` in the printed directory. The boot budget defaults to 600 seconds;
`--timeout-seconds` overrides it. Snapshot time is separate from the boot budget.
On timeout the script kills its own child process group, records the signal and exits
nonzero. `rehearsal.json` records candidate commit, Bun version, logical and copied database
sizes, available/required disk, snapshot/migration/boot/total times, exit code, signal and
whether the timeout fired. Attach that report to the issue; do not attach `boot.log` or
the database without sanitizing them. Keep the copy private and remove only your own
scratch directory after retaining evidence.

For a matched **database-only rollback** drill, first boot a consistent copy under the
previous binary in a fully isolated rehearsal instance. Verify its health, fences and
version, stop it, and take a consistent backup of that established database. Upgrade a
further copy with the command above. Restore the established backup to a fresh isolated
state root (no stale WAL/SHM files) and boot the same previous binary again. Compare the
preserved data and verify health/version again. Record the binary version and hash,
schema ledger, database sizes, timings and exit codes. This proves restoring the database
with its matching binary; it does not prove restoration of external files or credentials
stored outside the database.

This rehearsal proves server migration/boot safety, not daemon ONLINE attachment; the
customer-upgrade fixture arms and skew lane provide that separate evidence.
