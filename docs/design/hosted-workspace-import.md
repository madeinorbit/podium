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
| `POST /import/v1/begin` | `{ manifest, figures }` | the parts held, the handover public key |
| `PUT /import/v1/parts/:index` | the part's bytes | `{ index, held }` |
| `GET /import/v1/status` | | the state, the parts held, the progress; in every state, a waiting grant included, what this server takes: `schemaLevel`, `maxPackageBytes` and `minDaemonWireVersion`, so a source refuses before it fences its workspace. It spends nothing |
| `POST /import/v1/vault-key` | `{ ephemeralPublicKey, nonce, ciphertext }` | `{ state }` |
| `POST /import/v1/finish` | `{ moverMemberId }` | 202 `{ state: 'importing' }` |
| `POST /import/v1/abort` | | 202 `{ state: 'aborting' }` |

Every route is idempotent. A repeated step finds its effect in the spool or in the grant and
gives the same answer. Any api process may take any step: the state is the grant (the edition's
database) and the spool (object storage).

**Begin** checks the manifest as the importer would: format, schema level and tables. It then
checks the operator's size limit (`PODIUM_IMPORT_MAX_BYTES`) and the plan's counted limits with
the figures the source states. A refusal is final for that grant and is shown on the account page
with a plain reason, for example:

- "Your server runs another Podium version than this one (…). Update your server to the same
  version, then start the move again."
- "The workspace has 6 members; the plan allows 3. Upgrade the plan, then start the move again."

A begin with another manifest than the one already bound is refused.

**Part** checks the length and SHA-256 with one 40-byte ranged read of the index written at
begin. One conditional put stores the verified part. A repeated put of the same part succeeds
without replacing the object. The edge allows 16 MiB per part and 129 MiB per begin, including
a manifest of at most 128 MiB.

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

For 58 GB across about 102,000 parts, the planning target is **about 40 minutes frozen**.
That allows 20 minutes for upload at an effective 85 parts/s and 48 MB/s, and 20 minutes
for export, import and cutover combined. This estimate assumes the plan and the operator's
package limit admit the workspace. The actual time also depends on row count and storage
latency. Version 1 assigns one file range per part. Packing multiple files together would
require negotiating support with the receiver.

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
- `machines.presence_source` is null.

Every machine keeps its id and its ed25519 credential. Its daemon connects with only its server
address and workspace changed. The hosted hello applies the hosted daemon update rules from the
first frame. The source's daemon signing key is not part of the package and is not used.

## Limits

Counted and plan limits are checked twice:

- at begin, with the figures the source states;
- again in the job, from the imported rows, before the workspace opens.

A plan limit found in the job marks the grant `failed` with reason `plan-limit`. The owner can
upgrade and ask to finish again. Stored bytes are measured by the ordinary `usage.measure` job,
which is seeded when the workspace is provisioned.

## Evidence

- `apps/server/src/modules/workspace-import/workspace-import.test.ts` covers the whole move
  in-process: refusals, the rate limit, a resumed upload, a mover the package does not know, and
  aborts at three stages.
- The multi-process proof on the hosted shape is in podium-cloud:
  `apps/hosted-server/smoke-daemon/workspace-import.proof.test.ts`.
