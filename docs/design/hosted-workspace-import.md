# Hosted workspace import

A self-hosted workspace can move to the hosted service with all of its history. This document
describes the receiving side: the import routes on the hosted api role, the spool, the vault-key
handover and the background-worker job. The package format, the exporter and the importer are in
[workspace-package.md](workspace-package.md). The hosted edition's half (the grant, the account
page and the member mapping) is in the podium-cloud repository, `packages/platform/README.md`
("Moving a workspace in").

The decisions come from POD-7368 and are not reopened here:

- One server move with two target kinds, `machine` and `hosted`. This is the `hosted` kind.
- All history comes along. Transcripts and other files are stored unchanged under the
  workspace's prefix.
- Machines keep their ids and their credentials.
- The account that asked for the move becomes the owner, bound to the member id of the person
  who started the move on the source. Every other active member becomes a pending invitation
  bound to their member id.
- The source is fenced, not erased.

## The grant

The workspace's new owner asks for a **one-time import grant** on the account page. The grant:

- names one hosted workspace, created at once with registry status `importing`;
- is shown once, kept only as its SHA-256, and expires (24 hours by default);
- can be revoked until the import opens the workspace.

The server keeps no grant of its own. Every route hands the grant's hash to the plugin port
`WorkspaceImportGrants` (`apps/server/src/modules/workspace-import/grants.ts`), and the edition
answers from its database. The states are `waiting` → `receiving` (a package bound at begin) →
`importing` (finish asked) → `finished`, with `importing` → `failed` when a refusal the owner can
act on stops the import, and anything not yet opened → `aborting`.

A wrong, unknown, expired, revoked or used grant is refused on every route with
`{ error, message }` and no detail of the workspace.

## Routes

The routes live on the api role under `/import/v1`. The edge row `/import/` is unbound: the grant
names the workspace, and the front (Caddy) sends the request to an api process (round robin). The
grant is the bearer token.

| Route | Body | Answer |
| --- | --- | --- |
| `POST /import/v1/transcript-inventory` | sorted array of `[key, bytes, sha256]` | inventory digest, version and held index ranges |
| `GET /import/v1/transcripts/:offset` | | stored file digest and receipt, or null; for a ranged upload, the staged prefix length |
| `PUT /import/v1/transcripts/:offset` | one file or range (`x-transcript-range-start`) | digest and receipt after whole-object read-back, or staged prefix length |
| `POST /import/v1/transcripts/verify` | `{ receipts }` | verified `{ files, bytes, sha256 }` |
| `POST /import/v1/begin` | `{ manifest, figures }` | the parts held, the handover public key |
| `PUT /import/v1/parts/:index` | the part's bytes | `{ index, held }` |
| `GET /import/v1/status` | | the state, the parts held, the progress; in every state, a waiting grant included, what this server takes: `schemaLevel`, `maxPackageBytes`, `minDaemonWireVersion` and `updatePubkey` (the update key its machines pin, when it publishes one), so a source refuses before it fences its workspace. It spends nothing |
| `POST /import/v1/vault-key` | `{ ephemeralPublicKey, nonce, ciphertext }` | `{ state }` |
| `POST /import/v1/finish` | `{ moverMemberId }` | 202 `{ state: 'importing' }` |
| `POST /import/v1/abort` | | 202 `{ state: 'aborting' }` |

A retry can reach any api process. The grant lives in the edition's database. The spool and
the transcript files live in workspace object storage. Repeating an inventory returns a new
view of the files already held.

**Begin** checks the manifest as the importer would: format, schema level and tables. It then
checks the operator's size limit (`PODIUM_IMPORT_MAX_BYTES`) and the plan's counted limits with
the figures the source states. A refusal is final for that grant and is shown on the account page
with a plain reason, for example:

- "Your server runs another Podium version than this one (…). Update your server to the same
  version, then start the move again."
- "The workspace has 6 members; the plan allows 3. Upgrade the plan, then start the move again."

A begin with another manifest than the one already bound is refused. Begin and finish also
refuse a package whose update key rotation is missing, not signed by the key it names, or leads
to another key than this deployment's current one (see [The hosted
defaults](#the-hosted-defaults)).

**Part** checks the length and SHA-256 with one 40-byte ranged read of the index written at
begin. One conditional put stores the verified part. A repeated put of the same part succeeds
without replacing the object. The edge allows 16 MiB per part and 129 MiB per begin, including
a manifest of at most 128 MiB.

## Transcripts before the freeze

A hosted move has one fence and one commit. Before either, `server-transfer/transcript-copy.ts`
copies the transcript lake under the existing bearer grant. This step leaves the grant
`waiting`. Deploy the receiver and regenerate the hosted front before using the new source.
The front needs 128 MiB at `/import/v1/transcript-inventory` and 16 MiB at
`/import/v1/transcripts/`. A missing route stops the move while the source still serves.
A transcript object larger than 16 MiB goes in ordered ranges of at most 16 MiB, each PUT
carrying `x-transcript-range-start`; no front change is needed. Hosted stages the ranges under
`import-spool/transcript-ranges/`, assembles them, and only writes the final key after the
SHA-256 of the whole assembled object matches the inventory. An object of any size up to the
workspace import limit is allowed; the 16 MiB limit is per request, not per object.

1. With the mirror running, list `transcripts/` in ascending blob-key order and hash each
   object. The source remembers the version it read. A mirror can append, rotate, rewrite or
   remove a file. The inventory never assumes that a key is immutable.
2. The receiver accepts only unique, ordered transcript keys. It checks the workspace is
   unused, the size limit, plan and remaining grant lifetime at the maximum request rate.
   One inventory per workspace in `import-spool/transcripts` doubles as a ranged index.
   A conditional write to `import-spool/transcript-state` coordinates replacement, verification
   and binding. Replacement deletes obsolete and differently sized files before accepting
   writes. A held range only promises that a key of the right size is present.
3. Up to 16 workers copy missing files to their final workspace keys. Requests carry
   `x-transcript-version` and the offset of the newline preceding the tuple in the index.
   A file up to 16 MiB is one PUT; a larger file is several ordered ranges, each resumable by
   reporting its staged prefix length. The receiver looks up the key, checks the whole object's
   length and SHA-256 before its final conditional put (ranges are assembled first), reads
   back the stored bytes and returns their digest and a receipt. A tampered range fails the
   whole-object check and clears the staged bytes. A retry checks held files with GET and only
   uploads files whose digest differs or whose bytes or ranges are missing.
4. Drain and pause just the transcript mirror. Re-list, check file versions, hash changes and
   reconcile the inventory while the workspace is still writable. A file that changed during
   its first upload gets another chance here. Compare the hosted listing against every
   tuple. The receipt for each read-back is SHA-256 of `JSON.stringify([key, digest, etag])`.
   Both ends hash the concatenated lowercase hex receipts in key order. This checks that the
   listed versions are the ones read back, including same-size replacements.
5. The portable proof is the file count, byte total and SHA-256 of the concatenation of
   `JSON.stringify([key, bytes, sha256]) + '\n'` in that same order. Keys are ASCII and
   hashes are lowercase hex. The index's extra leading newline is excluded. Both sides must
   agree before the source proceeds. The move screen shows scan and copy progress and the
   verified proof, also saved as `record.hosted.transcripts` in the source journal.

The mirror remains paused through the switch. New machine output stays on the machines.
On reconnect they send it to the hosted mirror from the cursor imported with the rows.
The proof covers the set at that cursor. Later mirroring may immediately extend it.
Chat reads the imported history rows, packs and bodies. Those travel inside the fence.
Hosted opens only after the raw transcript set has been verified. A chat still awaiting
older history displays the existing copying message and fills in as history arrives.

The frozen export checks class totals and puts the proof in `manifest.transcripts`.
No transcript bytes are read or sent in that package. `manifest.files.transcript` retains
the full counts for quota and import checks. Begin binds exactly the verified proof to the
package. The importer refuses a mixture of a proof and transcript parts, and requires the
bound proof for this form of package. Ordinary self-contained packages, including moves
to another machine, still carry their files.

A failed copy leaves the source files in place and resumes mirroring. A transient failure
leaves the waiting grant and its staged files for a retry on the same grant, which reuses the
held bytes and ranges. A process restart requires another live check because the mirror pause
was local to the old process. An explicit source cancellation before the fence tells hosted
`abort` on the grant: the same `workspace-import.run` cleanup a revocation or expiry schedules
removes the workspace prefix, including the staged files, ranges and index. Revocation or
expiry of a waiting grant does the same. An in-flight write that finishes after cancellation
schedules cleanup again. After success, spool cleanup removes the index, control data and range
staging along with the ordinary import spool. No source server process is needed after the
commit.

## Upload time and limits

The source keeps up to **16 uploads and 64 MiB of part data** in flight. A free slot takes
the next missing part as soon as the byte budget permits. The source checks each range again
on every attempt. A lost reply triggers a status check before retry. A permanent failure
stops new work and drains outstanding requests before abort. The journal records progress
at most twice a second plus initial and final totals. A repeated begin uses the receiver's
held ranges, including gaps, so a delayed progress update cannot skip an upload.

At 85 ms round-trip time, 16 slots can cover about 188 small parts per second before storage
and transfer costs. The grant allows **200 attempts per second**, including at most **32
of 1 MiB or more**. The counters share one database statement across all API processes.
Begin advertises the overall rate as 12,000 parts per minute for existing sources. Excess
requests receive HTTP 429 with `Retry-After: 1` before any object storage work.

Transcript PUTs and read-back requests share the grant's upload counters. The import byte
limit includes the verified transcript bytes once, in addition to the package parts.
The frozen upload contains rows, artifacts, chat packs and bodies and every other required
file class. Its duration depends on their size, the row count and storage and network
latency. Version 1 assigns one file range per part.

## The spool

Parts are spooled to object storage under the workspace's own prefix (`import-spool/…`,
`spool.ts`), so an abort or a purge of the workspace removes them with everything else. The
manifest and the sealed vault key are kept there too. Storage is never called inside a database
transaction.

## The vault-key handover

The source's vault data key must arrive without passing through a log, a job row or an answer.

1. Begin answers an X25519 public key for this import. Its private key is kept in the spool,
   wrapped by the server's vault key provider.
2. The source seals its data key to that key: an ephemeral X25519 key, HKDF-SHA-256 with the
   workspace id and the package digest in the context, AES-256-GCM
   (`sealVaultKeyHandover`, `@podium/runtime/vault-key-handover`, the one copy both sides import).
3. The route opens the seal, compares the key with the manifest's vault check value, and keeps
   the seal (not the key) in the spool.

The job opens the seal again when it runs. A key that does not match the check value is refused
at the route, before any row is written.

## The job

Finish verifies every part is present, moves the grant to `importing` and schedules
`workspace-import.run`, an install-level job
keyed by the workspace id, on the background worker. No row is written in a web request. Each
poll during import can report the complete range from the byte length of the part index.
The job checks presence from one paginated spool listing per run and verifies every part's
length and digest when reading it. Each run reads the grant and resumes from stored state.

- **importing**: the importer reads the spool into the pools' database and the workspace's object
  storage. It can resume at any part through its progress row. Once every part is in, and before
  the workspace opens:
  - the mover must be an active member in the package;
  - the active members and live machines must fit the plan;
  - the platform must `open` the grant. From then on nothing aborts the import.

  The importer then verifies the data and lifts the `importing` suspension. The platform maps the
  members (`finished`), and the spool is removed.
- **aborting**: everything the import wrote is removed (rows, files, the change feed, then every
  object left under the workspace's prefix, the spool included). The platform then removes its
  own rows (`aborted`).
- **finished**: only a spool left behind by a crash is removed.
- **no grant**: the platform has already removed it, so whatever the pools still hold is removed.

The job's payload is the workspace id and the grant id. Neither the grant's text nor the vault key
is in it.

## The hosted defaults

The rows are written with `HOSTED_RESETS`:

- `users.account_id` is null. A member keeps no login id from the source; the platform binds
  hosted accounts.
- `users.membership_version` is 0. The source counted its own membership changes; the platform
  starts at 1, and a row with a higher number would ignore its changes, the owner's account first.
- `machines.presence_source` is null.

Every machine keeps its id and its ed25519 credential. Its daemon connects with only its server
address and workspace changed. The hosted hello applies the hosted daemon update rules from the
first frame.

### How the machines' update pin moves

A machine pins its server's update public key when it pairs. It refuses a server that offers
another key unless a chain of signed rotations leads from its pin to that key
(`acceptsUpdateKeyRotation`). A self-hosted server signs its own updates, so its machines pin
its key, and the hosted deployment offers another one. The pin moves with the workspace:

1. The status route states the deployment's update key (`updatePubkey`). The source records it
   with the move.
2. Fenced, at export, the source signs one rotation `{ from: its key, to: the hosted key }` with
   its update private key. The package carries the source's public key and the rotation in
   `manifest.updateKey`. That is a signature, not a secret. The private key stays in the source's
   process and is in no package, command row, journal or log.
3. Begin and finish refuse a missing rotation, one not signed by the key the package names, and
   one that leads to another key than the deployment's current one. The source then goes back
   to serving, and the owner starts the move again. The job checks the signature once more
   before it writes the workspace.
4. The import stores the rotation for that workspace, in the transaction that opens it
   (`workspace_meta`, key `server_move.update_key_rotation.v1`). A later export leaves it out.
5. Every hello of the workspace's machines serves the deployment's chain, the move's rotation,
   then the deployment's chain again from the key the move led to. A machine that was online
   takes the hosted key on its first hosted hello. A machine that was offline during the move,
   and even through later rotations of the hosted key, does the same when it connects. A
   machine pinned to any other key stays blocked; nothing drops a pin.
6. Every update grant carries the same chain (`updateKeyRotations`), whether a machine process
   or the live directory wrote it first. A machine's daemon and its parent each hold the pin, and
   each follows the chain at its own hello. The grant reaches the parent through the daemon. In
   the first test move of the primary copy, the parent checked hosted's first grant with the
   source's key ten seconds before it took the rotation itself. That grant was refused and never
   sent again. The parent now trusts the grant's signer only when the chain leads from its own pin
   to that key, signature by signature, and the pin itself still moves only at a hello.

The hosted chain must be whole for that last point. The publisher
(`scripts/prepare-hosted-daemon.ts`) writes the chain beside the build as `rotations.json`. A
build that rotates the key passes the previous build's file in
`PODIUM_HOSTED_DAEMON_PREVIOUS_ROTATIONS_FILE`, and the publication carries every rotation
since the first key.

No rotation is needed, and none is stored or served, when the source has no update key (its
machines pin nothing of it) or the deployment publishes none.

A move between self-hosted servers needs no rotation: the installation section carries the
update signing key itself (`server_secrets`), so the new server signs with the same key.

A move from Podium Cloud to a self-hosted server is not covered. The hosted key is not bound to
one workspace, so it never signs a rotation to a customer's key. In that direction each machine
takes the new key by hand with `podium update-key trust`.

## Limits

Counted and plan limits are checked twice:

- at begin, with the figures the source states;
- again in the job, from the imported rows, before the workspace opens.

A plan limit found in the job marks the grant `failed` with reason `plan-limit`. The owner can
upgrade and ask to finish again. Stored bytes are measured by the ordinary `usage.measure` job,
which is seeded when the workspace is provisioned.

## Evidence

- `server-transfer/hosted-move.test.ts` covers the live copy, changed files, a lost connection,
  a rejected proof before fencing, the frozen package and mirroring from the imported cursor.
  `workspace-import/workspace-import.test.ts` covers read-back, binding, expiry, quotas and
  cleanup of a waiting grant. `MachinesPanel.test.tsx` checks the progress and proof.
  `ChatView.machine-offline.test.tsx` checks pending history and its arrival.

- `apps/server/src/modules/workspace-import/workspace-import.test.ts` covers the whole move
  in-process: refusals, the rate limit, a resumed upload, a mover the package does not know, and
  aborts at three stages. It also covers the update key rotation: missing, foreign and stale
  rotations are refused, the source-signed one is stored, and its chain leads every pin to the
  current key.
- `apps/server/src/gateway/peer-handshake.test.ts` serves the stored rotation in a returning
  machine's hello. `apps/server/src/modules/server-transfer/hosted-move.test.ts` checks that the
  source signs it while fenced, and that no private key reaches the spool.
- The multi-process proof on the hosted shape is in podium-cloud:
  `apps/hosted-server/smoke-daemon/workspace-import.proof.test.ts`.
