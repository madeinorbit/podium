# Cloud machines

Status: **approved 2026-12-12 by the design session POD-7368**, under the operator's standing design
mandate. The operator is told and can overrule. Nothing of this is built yet. Cloud machines come
after the hosted launch: no launch task waits on POD-6968.

This record is the design for machines that Podium hosts for a member, so that a customer needs no
computer of their own to run agents. It binds the implementation tasks under POD-8434. Where it
differs from the planning artifact (`plan.md` on POD-8434) or from a task brief, this record wins;
section 11 lists the briefs it changes.

It holds for every answer of the provider decision POD-8508:

- **A**, a managed sandbox service;
- **B**, plain IaaS virtual machines that are stopped while asleep;
- **C**, our own virtualization hosts.

The main text names no provider mechanism. What differs by option is in the appendix
[Per provider option](#appendix-per-provider-option). The inference decision (POD-8509) is named
where it matters and does not change this design.

Facts were read on 2026-12-12 from podium `integrate/6951-cloud-hosting` (0fcb26598f), podium-cloud
`main` (d52756a8), and two unmerged prototypes: podium-cloud `issue/7210-cloud-sandboxes`
(7dd16336) and podium `issue/7212-cloud-machines-in-podium` (ff033e67cc, 2026-11-20).

## Contents

1. [Terms](#1-terms)
2. [What exists today](#2-what-exists-today)
3. [The design in one page](#3-the-design-in-one-page)
4. [Decisions](#4-decisions)
5. [Settled questions](#5-settled-questions)
6. [What a member sees](#6-what-a-member-sees)
7. [Failure and recovery](#7-failure-and-recovery)
8. [What the operator sees](#8-what-the-operator-sees)
9. [Wire contract](#9-wire-contract)
10. [Names this record fixes](#10-names-this-record-fixes)
11. [Changes to task briefs](#11-changes-to-task-briefs)
12. [Left out](#12-left-out)
- [Appendix: Per provider option](#appendix-per-provider-option)

## 1. Terms

- **Cloud machine:** a virtual machine Podium runs for one member of one workspace. To Podium it is
  a machine like any other: a `machines` row, a daemon, sessions.
- **Control plane:** the private podium-cloud service (`apps/control-plane`) that creates, sleeps,
  wakes, backs up and deletes the virtual machines. It holds the provider credentials. Podium talks
  to it; client apps never do.
- **Runtime:** the control plane's record of one virtual machine. Its id is the **runtime ref**.
- **Operation:** one lifecycle change in the control plane (create, sleep, wake, …), a row run whole
  by the control plane's own operation worker. Operations are not jobs.
- **Job:** a row of Podium's `jobs` table, run whole by Podium's **background worker**.
- **Platform:** whatever runs under the virtual machine: our host (C), the provider's hypervisor
  (B), or the sandbox service (A).
- **Client app:** web, desktop, phone or CLI.

## 2. What exists today

Re-checked against the branches named above. Corrections to `plan.md` are marked *(corrected)*.

**Podium, landed:**

- `apps/server/src/cloud-runtime.ts`: the `CloudRuntimeProvider` interface (capabilities,
  createCloudMachine, createCloudAgent, getRuntime, stopRuntime, wakeRuntime), an HTTP client for
  the control plane's `/v1` routes with one bearer token (`PODIUM_CLOUD_PROVIDER=hosted`,
  `PODIUM_CLOUD_API_URL`, `PODIUM_CLOUD_INTERNAL_TOKEN`), and a disabled provider.
- `apps/server/src/modules/cloud/service.ts` serves the commands of
  `packages/commands/src/cloud/contracts.ts`: `cloud.capabilities`, `cloud.createMachine`,
  `cloud.stop`, `cloud.wake`, and two per-session commands removed by
  [decision 4.12](#412-removal-of-the-per-session-cloud-surface). The tenant is the bound
  workspace. Podium stores nothing about runtimes: every read asks the provider, from inside the
  request. No client app calls `cloud.*`.
- A `machines` row cannot exist without credential material. CHECK `machines_credential_material`
  (SQLite: migration `20260917201350_machine-keypair-credential`; Postgres: the baseline
  `20261211134313_baseline`; both in `apps/server/src/migrations/*schema.ts`) allows only
  `bearer-hash` with a hash, or `ed25519` with a 51-character `ed25519:` key.
- `authenticateDaemon` (`apps/server/src/modules/machines/enrollment.ts`): the daemon proposes its
  own machine id at pair. An existing unrevoked row is refused ("machine id already registered").
  A pairing grant (`PairingGrant`, `modules/machines/service.ts`) can name an id only in two ways:
  `replaceMachineId` for a **revoked** row, and `clientRegistration` for a client-app
  registration. *(corrected: `plan.md` said a code "can be scoped to an existing machine
  identity"; it cannot, for a live or a not-yet-enrolled row.)*
- `MachineJoinEnvelope` (`packages/protocol/src/pairing.ts`): `serverUrl`, `pairCode`,
  `workspaceId`, `podiumManaged`, `name`; no machine id.
- Pairing codes are hashed rows (`machine_pairing_codes`, `apps/server/src/hub/pairing.ts`), 10
  minutes, single use, at most 5 mints a minute per owner.
- Plan limits (POD-8439, `apps/server/src/plan-limits.ts`): the server asks
  `PodiumPlugin.workspaceLimits` before a transaction and compares inside it. The machine limit
  counts live rows (`machines.liveCount`: not revoked, not superseded) and is checked at pair and
  at client registration.
- Workspace suspensions (POD-8490): table `workspace_suspensions`, kinds billing, abuse, deletion.
- Machine commands are rows that wait for an offline machine
  (`modules/machine-commands/service.ts`). Machine settings travel down as `machineSettingSet` with
  a revision and are confirmed by the daemon (wire family `machine-settings`).
- Vault credentials reach a session only at start, over the encrypted link
  (`modules/credentials/attach-access.ts`); the ChatGPT plan is an issued type (`issueToken`).
- Jobs (`modules/jobs/kinds.ts`): a run ends `done`, `more`, or `{ again: { at | delayMs } }`;
  recurring kinds exist. The runner runs 4 ordinary runs at once across all workspaces; POD-8458
  plans per-workspace fairness.
- Identity (`packages/identity`) can sign in with GitHub and link accounts (`accountLinking`,
  encrypted OAuth tokens). Nothing in either repository mints a GitHub App token.
- ADR 15 D2: the server runs no timer about a session, a terminal or an agent, and derives no
  machine status; starting and deleting a cloud machine stays with the server.

**Podium, unmerged prototype** (POD-7212, 33 files, based on an older tree): list and destroy, the
server mints a pairing code and passes a join token to the control plane, a web "New cloud
machine" dialog. Ideas only; its base is stale.

**podium-cloud, landed (`main`):** `packages/runtime-provider` (types, a driver for one managed
sandbox service, a stub); `apps/control-plane/src/app.ts` (`/v1` routes, no store). `apps/hosted-server/src/
machine-registration.ts` and `workspaces.machine_id` belong to the older plan of one hosted
machine per workspace, not to cloud machines. The plan catalog and entitlements (POD-8440,
`packages/platform/src/billing`) landed; plan limits are `workspacesPerOrg`, `membersPerWorkspace`,
`machinesPerWorkspace`, `storedBytesPerWorkspace`. The front (Caddy) answers 404 for `/operator/*`
and never forwards it, and every process refuses it from the front's address too (R11, POD-9108).

**podium-cloud, unmerged prototype** (POD-7210, 285 files, 84k lines):

- `services/sandbox`: a host service for running virtual machines on our own hosts, imported from
  another project, with a guest agent, an egress firewall, a warm pool, snapshots, previews and
  desktop streaming (option C's starting point).
- The machine image: `services/sandbox/images/machine/build.sh` and `provision-guest.sh`
  *(corrected path)*.
- A control plane with a SQLite store (`apps/control-plane/src/store.ts`: `machines`,
  `operations`, `quotas`, `warm_machines`, `settings`), a leased, checkpointed operation worker
  (`worker.ts`), operation kinds `create | sleep | wake | update | reset | restore | backup | delete`,
  and `openapi.json`. Two partial unique indexes: one active operation per machine, and one
  idempotency key per tenant.
- The join token is kept in the create operation's `secret` column while it runs *(corrected:
  the column is `operations.secret`)*.
- Driven live on one test host: create 9.4 s (warm pool), sleep 12.7 s, wake 26 s, delete.

## 3. The design in one page

- One virtual machine per member of one workspace. It never serves two workspaces and is never
  shared with another member.
- Creating one writes, in one transaction, a `machines` row in a new **pending** credential state,
  a `cloud_machines` row and a job. The machine shows at once in every machine list and picker.
  Commands for it wait in rows, as for any offline machine.
- Podium holds what the customer sees and decides. The control plane holds what the
  infrastructure needs. Neither copies the other's tables.
- An api process only writes rows. The background worker runs short jobs that ask the control
  plane for an operation and end. The control plane reports each operation's end to Podium. A
  recurring reconcile job catches a lost report. No job waits.
- The machine enrolls itself. It boots with no secret, makes its own key pair, and asks for
  enrollment through a layer it cannot forge. Podium mints a pairing code bound to the pre-created
  machine id and to that public key.
- Wake on use: a command for an asleep cloud machine wakes it, in the same transaction. Idle
  sleep: the daemon decides from a setting and reports it; the server then stops the virtual
  machine.
- Repositories through one Podium GitHub App. A token is minted for one repository at a time, and
  only for a repository the owning member can reach on GitHub.
- Vault credentials per session, as today. Nothing secret is on the image or in a row.
- Plan limits through the existing plan-limit seam; suspensions sleep every cloud machine. The
  control plane meters awake time.
- The per-session cloud surface is removed.

## 4. Decisions

### 4.1 One virtual machine per member of one workspace

A cloud machine is one virtual machine with its own kernel. It belongs to one member (owner and
custodian) of one workspace.

- **Not per workspace.** An agent can read every process environment and home directory on its
  machine. A machine shared by members would expose each member's delivered API keys and logins to
  the others' agents. One member's runaway agent would also starve the rest.
- **Not per session.** A per-session machine loses working copies between sessions, boots on every
  start, and is not a machine like any other.
- **Cost** scales with awake hours, not with members, except for home disks and spare capacity.
  The per-member choice costs little more than per workspace.

A member may have several cloud machines, within the plan's limits (4.11). Isolation between
members' machines is the platform's job; every option must give each machine its own kernel and
no shared filesystem.

### 4.2 A Podium machine from the first moment

`cloud.createMachine` writes, in one transaction:

1. a `machines` row for a new machine id: credential kind `pending` (5.1), owner and custodian =
   the caller, `podium_managed` = true, assignment `{ server: false, agentExecution: true }`;
2. the `cloud_machines` row: `power_desired = awake`, `power_observed = provisioning`,
   `generation = 1`;
3. a `cloud-machine-create` job.

It answers the machine id. The machine shows in every list and picker at once, offline, with its
cloud state. Issue start and session start can target it; their commands wait in rows until the
daemon connects. The plan's machine limit (POD-8439) counts the pending row as a live machine,
because it is one: the limit is checked when the row is created, and not again when the machine
enrolls into its own row (5.1).

### 4.3 Records

**Podium** (workspace database, SQLite and Postgres, synced to client apps, workspace-scoped):

`cloud_machines`:

| Column | Type | Meaning |
| --- | --- | --- |
| `workspace_id` | text | PK part; composite FK to `machines` |
| `machine_id` | text | PK part; FK `machines (workspace_id, id)` |
| `runtime_ref` | text, null | the control plane's runtime id; null until the create job stores it |
| `size` | text | `small` \| `medium` \| `large` |
| `power_desired` | text | `awake` \| `asleep` \| `deleted` |
| `power_observed` | text | `provisioning` \| `awake` \| `sleeping` \| `asleep` \| `waking` \| `restoring` \| `failed` \| `deleting` \| `deleted` |
| `generation` | integer | bumped by each power command; part of every idempotency key |
| `operation_ref` | text, null | the control-plane operation this generation asked for |
| `operation_kind` | text, null | its kind |
| `observed_at` | text | when `power_observed` was last written |
| `failure_code` | text, null | stable code (`no-enrollment`, `not-responding`, `platform-lost`, `quarantined`, `limit`, `control-plane`) |
| `failure_reason` | text, null | the authored sentence a person reads |
| `sleep_after_minutes` | integer | default 30; 0 = never |
| `created_by_user_id` | text | the member who created it |
| `created_at` | text | |

`machines` gains the credential kind `pending` (5.1). It gains no `idle_since` column (5.6).

**Control plane** (podium-cloud platform Postgres; POD-8510): `runtime_machines`,
`runtime_operations`, `runtime_quotas`, `runtime_warm_pool`, `runtime_settings`, with the
prototype's columns minus `operations.secret`, plus:

- `runtime_machines.podium_machine_id` (for the operator's view);
- `runtime_usage_intervals` (POD-8524);
- `runtime_abuse_signals` (POD-8522);
- `runtime_operator_actions` (POD-8527);
- `runtime_backup_keys` (5.7; under C and where 5.7 needs it).

Neither side copies the other's table in memory. Podium's `power_observed` is the last state the
control plane reported or the reconcile job read.

### 4.4 Who does what

- **api process:** only writes rows. Commands `cloud.createMachine`, `cloud.sleep`, `cloud.wake`,
  `cloud.delete`, `cloud.setSleepAfter`, `cloud.retry`, `cloud.restore`, and the query
  `cloud.capabilities`. Each power command sets `power_desired`, bumps `generation`, clears
  `operation_ref`, and inserts its job, unique per machine and kind while pending. It also serves
  the two private routes of section 9.2.
- **Background worker:** job kinds `cloud-machine-create`, `cloud-machine-wake`,
  `cloud-machine-sleep`, `cloud-machine-delete`, `cloud-machine-reboot`, `cloud-machine-restore`,
  and the recurring `cloud-machine-reconcile`. How they run is in 5.5. No HTTP call runs inside a
  transaction.
- **Machine process:** serves the cloud machine's daemon link like any daemon's, and handles its
  reports (5.6) and its git credential asks (4.8).
- **Control plane:** keeps its own operation rows and worker. It is a separate private service
  that holds the provider credentials. Its operations record each finished step, so a restart
  never makes two virtual machines.

Who may: `cloud.createMachine` needs the capability to add a machine. The other commands need
`manage` on that machine (owner or admin; delegated grants do not exist on cloud machines, 5.3).
A command naming another workspace's machine is refused exactly like an unknown machine.

### 4.5 Enrollment by pull, no stored secret

The image holds no secret. On first boot:

1. A first-boot unit runs `podium machine-key`. It creates the machine's ed25519 key pair on the
   home disk if there is none, and prints the public key.
2. It asks for enrollment with that public key. The ask reaches the control plane with proof, made
   by the platform, of which runtime asks (5.8; per option in the appendix).
3. The control plane maps the proof to exactly one runtime and tenant. It calls Podium's private
   route `POST /internal/cloud-machines/enroll` with `{ workspaceId, runtimeRef,
   machinePublicKey }` (9.2).
4. Podium checks that a `cloud_machines` row has that `runtime_ref` in that workspace and that its
   `machines` row is `pending` and not revoked. It mints a pairing code with
   `enrollMachineId` = that machine id, `enrollPublicKey` = the given key, owner = the creator,
   `podiumManaged` = true, 10 minutes. It answers the join payload (`encodeJoin`) with the
   envelope's new `machineId` field. Any other state answers 404 with no detail.
5. The control plane passes the payload to the machine and stores and logs nothing of it.
6. The machine runs `podium join-config`. The daemon pairs under the pre-created id with its key.
   Podium turns the pending row into an `ed25519` row (5.1).

A retry mints a new code, and the previous unused code of that machine is deleted. After pairing,
the machine key on the home disk is the credential; a wake needs no enrollment. An ask that
arrives before the create job stored `runtime_ref` gets 404; the machine retries with back-off for
up to 10 minutes.

### 4.6 Power: wake on use and idle sleep

- **Sleep** is a clean guest shutdown; the home disk is kept. **Wake** boots it again.
- **Wake on use.** When a machine command is created for a machine whose `cloud_machines.
  power_desired` is `asleep`, the same transaction checks the limits (4.11), sets it to `awake`,
  bumps `generation` and inserts one `cloud-machine-wake` job. The hook sits in the command
  creation path of `modules/machine-commands`, not in each feature. A refused wake leaves the
  command waiting with its own expiry and writes the refusal into `failure_reason`.
- **Idle sleep** is decided by the daemon (5.6).
- A vault credential for a session started while the machine slept is attached when the command
  reaches the woken daemon, never earlier (today's order in `attach-access.ts`).

### 4.7 Image and updates

- One machine image per Podium release, built in podium-cloud CI from the headless bundle. It
  carries the daemon, the agent CLIs, git, common toolchains, the first-boot unit, the git
  credential helper setting (4.8), and no secret.
- Two disks, or the platform's equivalent: a **system** disk from the image, replaceable, and a
  persistent **home** disk with working copies, agent homes, caches and the machine key.
- The daemon updates itself through the ordinary update path. Agent CLIs update through Podium's
  managed installs. The OS is replaced by a newer image at a wake, where the platform allows it
  (appendix). An old daemon is handled by the update path only.

### 4.8 Repository access through a GitHub App

- One Podium GitHub App for the hosted service. Permissions: contents read/write, pull requests
  read/write, metadata read; no administration. A workspace admin installs it from workspace
  settings. The platform records each installation in `github_installations` (POD-8520).
- A token is an **installation token restricted to one repository**, minted per need, never
  stored. It reaches a session at start through access delivery, like a vault credential (new
  credential type `github.installation`, store "issued"). It is renewed through the git
  credential helper `podium git-credential`. The helper asks the local daemon; the daemon asks
  the server over the machine link (machine query `git.credential`). The answer goes to git on
  stdout and is never written to disk, a row, a command file, a job payload or a log line.
- **Who may reach what:** settled in 5.2. In short: only repositories that the owning member can
  reach on GitHub, checked before every token.
- The credential type is delivered only to cloud machines. A member's own machines keep their own
  git setup. A member may still put a personal GitHub token into their vault as an ordinary vault
  credential.
- Self-hosted Podium binds no token source; the type is unavailable there and refuses with a
  sentence. Other git hosts can add a source later.

### 4.9 Vault credentials per session

Vault credentials (API keys, the Claude token, the ChatGPT plan) are delivered per session as
today. That already meets "never on the image". Login propagation does not run on cloud machines.
A login the member makes inside the machine stays on its home disk. Which credential types are
offered on hosted hardware is POD-8509's answer, applied by POD-8528.

### 4.10 Network policy

The policy is the same under every option; the enforcement point is in the appendix.

- Outbound internet allowed. Inbound: none. The daemon dials the public edge like any daemon.
- Blocked: every private, link-local, CGNAT and metadata range, the platform's own hosts or
  control endpoints, other cloud machines, our internal services, and outbound TCP 25, 465 and
  587. Any exception an option needs is named in the appendix.
- Per-machine caps by size: sustained bandwidth, new outbound connections per second, CPU and
  memory as the size, disk as the quota.
- Abuse signals and quarantine: 5.4 and section 8. No automatic deletion on a signal.

### 4.11 Limits, suspensions and usage

- **Limits** come from the plan catalog through the existing seam `PodiumPlugin.workspaceLimits`.
  `WorkspaceLimits` gains `cloudMachines?: { perMember, awakePerMember, awakePerWorkspace, sizes,
  awakeHoursPerMonth? }`. The catalog's plan `limits` gains the same object. Absent means "no
  cloud machines" (5.10). The limits are read before the transaction and compared inside it, as
  the machine limit is today: in `cloud.createMachine`, `cloud.wake` and the wake-on-use hook.
  Refusals use the plan-limit refusal (`plan_limit_reached`) with new limit names
  (`cloudMachines`, `cloudMachinesAwake`, `cloudMachineSize`, `cloudMachineHours`) and authored
  sentences in one file.
- **Awake hours** are compared against a Podium database row, never against a control-plane call
  inside a transaction. Billing's usage job writes that row from `GET /v1/usage`. Until that job
  exists, the hours limit is not enforced.
- **Suspensions** (`workspace_suspensions`): when a suspension at level `suspended` or `deleting`
  is set, the same transaction sets every cloud machine's `power_desired` to `asleep` and inserts
  sleep jobs. While it lasts, create and wake (including wake on use) are refused with the
  suspension's sentence. Lifting it wakes nothing. `read_only` refuses create and wake but sleeps
  nothing.
- **Usage:** the control plane records awake intervals and disk size per runtime
  (`runtime_usage_intervals`) and answers `GET /v1/usage`. Billing reads it; the daemon's word is
  never used for anything billed (ADR 15 D7).
- The control plane's own quotas (`runtime_quotas`) stay as an operator safety net. They answer
  `quota_exceeded`, which Podium shows as "Cloud machines are at capacity. Try again later."

### 4.12 Removal of the per-session cloud surface

"An agent in the cloud" is a session on a cloud machine, and moving one there is the ordinary
session move. Removed in Podium:

- the runtime kind `'cloud-agent'` of `CloudRuntimeKind`;
- `createCloudAgent`, `CloudAgentRequest`, `CloudAgentKind`, `toCloudAgentSourceSession`;
- the commands `cloud.createAgent` and `cloud.moveSession`;
- `CLOUD_HARNESS_KINDS` and `harnessSupportsCloud`, with their uses in `packages/model`,
  `packages/harness` and the command-plane tables.

`cloud.stop` is renamed `cloud.sleep`. In podium-cloud, `POST /v1/cloud-agents` is removed. The
header comments of `modules/cloud/service.ts` and `cloud-runtime.ts` are rewritten for this shape
by the task that changes them (POD-8516). The removal itself is POD-8586. Phases 1 to 3 of
`docs/cloud/multitenant-cloudflare-architecture.md` are marked superseded by this record.

## 5. Settled questions

The eleven open questions of the review (`review.md` on POD-8434). Each has the decision, then the
reason.

### 5.1 Machine identity before enrollment

**Decision: a `pending` credential kind on the `machines` row, a grant field naming the
pre-created id and key, and an envelope field carrying the id.**

Schema, in SQLite and Postgres:

- `machines.credential_kind` accepts `'pending'`.
- CHECK `machines_credential_material` becomes:

  ```sql
  (credential_kind = 'bearer-hash' AND token_hash <> '' AND public_key IS NULL)
  OR (credential_kind = 'ed25519' AND token_hash = '' AND public_key IS NOT NULL
      AND length(public_key) = 51 AND substr(public_key, 1, 8) = 'ed25519:')
  OR (credential_kind = 'pending' AND token_hash = '' AND public_key IS NULL)
  ```

- **SQLite** cannot alter a CHECK: the migration rebuilds `machines` with the generator and the
  hand edits that `20261118101338_workspace-keys` used. It creates `__new_machines`, copies
  `rowid` and every column, drops, renames, and recreates the indexes, with foreign keys
  deferred.
- **Postgres:** one statement, `ALTER TABLE machines DROP CONSTRAINT machines_credential_material,
  ADD CONSTRAINT machines_credential_material CHECK (…)`. Every existing row already satisfies the
  wider check.
- A pending row has `hostname = ''` until it pairs.

Protocol and grant:

- `PairingGrant` gains `enrollMachineId?: MachineId` and `enrollPublicKey?: string`. Only the
  enroll route sets them, and always both.
- `MachineJoinEnvelope` gains `machineId?: string` (still `v: 1`; an optional field). `podium
  join-config` writes it as the machine's id in the local machine state before the first pair. If
  that state already holds a credential for another id, it refuses.

Rules in `authenticateDaemon` and the store:

- **Hello on a pending row is never accepted.** `getMachineByToken` accepts only `bearer-hash`
  and `verifyMachineSignature` only `ed25519`, so a pending row already fails both. A test pins
  this, and `rotateCredential` refuses a pending row too.
- **Pair with a grant carrying `enrollMachineId`:** the frame's `machineId` must equal it, and the
  frame's `publicKey` must equal `enrollPublicKey`. The row must exist, be `pending`, not revoked,
  and have the grant's owner as custodian. The enrollment is a conditional update
  (`… WHERE credential_kind = 'pending' AND revoked_at IS NULL`) to `ed25519` with the key and
  hostname. One changed row means enrolled; none means "machine id already registered".
- **The machine limit is not checked again at this pair.** The pending row was counted when it
  was made.
- **Pair over a pending row with any other grant** (none, `replaceMachineId`,
  `clientRegistration`) is refused as today: "machine id already registered". A daemon that
  guesses a pending id gets nowhere.
- `credentialIncarnation` answers `undefined` for a pending row, so no replacement code can name
  it.
- A pending row that is deleted (`cloud.delete`) is revoked like any machine. The CHECK allows a
  revoked pending row.

**Reason.** The other option, no `machines` row until pairing with `cloud_machines` holding the
intended id, breaks decision 4.2:

- pickers, issue start and session start would need a second source of machines;
- machine commands, which are rows keyed by machine, could not wait for it;
- the machine limit would miss it.

The pending kind costs one CHECK change. It keeps every reader of `machines` as it is: a pending
row is simply an offline machine. Binding the code to the public key (`enrollPublicKey`) also
means that someone who intercepts the join payload cannot pair a daemon of their own (5.8).

### 5.2 Repository access through a GitHub App

**Decision: a cloud machine may reach only the repositories that its owning member can reach on
GitHub, never the union of the workspace's installations. The member's reach is known from a
linked GitHub identity and a per-repository permission check before every token. A member with no
linked identity gets no repository access.**

How a token is minted, for (workspace, machine, repository):

1. The machine has a `cloud_machines` row. Its owner is member M. The repository is covered by an
   installation in `github_installations` for this workspace, and that installation is not
   suspended.
2. M has a linked GitHub account: an identity `account` row with provider `github`, which holds
   GitHub's numeric user id. It is made by signing in with GitHub or by linking GitHub in account
   settings (the identity stack's account linking).
3. The token source resolves the current login from the user id, then asks GitHub for M's
   permission on that repository (the repository collaborator permission endpoint, called with an
   installation token). The answer includes organization and team grants.
4. Permissions map as follows:
   - `admin`, `maintain` or `write`: contents write, pull requests write;
   - `triage` or `read`: contents read;
   - `none`, or an error: refused.
5. It mints an installation token with `repositories = [that one]` and the mapped `permissions`.
   It returns `{ token, expiresAt }` and stores nothing.

- **Refusals:** each one is an authored sentence and a credential event without the secret.
  - No link: "Link your GitHub account in Account settings to use repositories on cloud
    machines."
  - No permission: "Your GitHub account has no access to owner/name."
- **No cache:** the permission answer is not kept; each mint asks again. One mint per session start
  and about one renewal per hour per repository is well within GitHub's rate limits.
- **Scope on the machine:** the helper may ask for any repository, not just the session's. Every
  session on the machine is the owner's (5.3), so the per-member check is the real boundary.
- **Where the code lives:** the token source sits in podium-cloud (platform). It is bound through
  the plugin seam as the `github.installation` issuer. The open-source server sees only "issue a
  token for (member, repository)".

**Reason.** An installation token carries the App's rights, not the member's. Without this check,
any member who can start a session in an installed repository would get a write token for it,
even with no GitHub access of their own. A user-to-server token would carry the member's reach by
itself. But it cannot be restricted to one repository, and its refresh token would be a
long-lived secret to keep per member. The permission check keeps tokens to one repository and
keeps no member secret.

### 5.3 Use grants on cloud machines

**Decision: forbidden.** `machines.share` refuses a machine with a `cloud_machines` row, with
the sentence "Cloud machines belong to one member and cannot be shared." `machineUseAllowed`
also ignores any grant row on such a machine, as a second fence. Custody may move only on the
member-left path (POD-8525): an admin may take over a machine whose owner left the workspace.
`machines.transferOwnership` between two active members is refused. When an admin takes over,
the client app warns that logins made on the machine stay on its home disk.

**Reason.** A grant would bring back the cross-member exposure that one machine per member
avoids. The grantee's delivered keys would be readable by the owner's agents and the other way
round. The GitHub rule of 5.2 would also no longer bound the machine. A warning does not make
that safe; making a second machine is cheap.

### 5.4 Activity for abuse signals

**Decision: Podium sends no activity or `idleSince` to the control plane. The "CPU busy while no
session works" condition is dropped.** POD-8522 keeps signals that the control plane measures
itself:

- CPU at or above 90 % of the size for 6 hours without a break;
- outbound connection rate at its cap for 5 minutes;
- egress above 50 GB in a day;
- connections to known mining-pool ports and hosts.

`POST /v1/runtimes/:id/activity` is removed. Signals raise operator review only.

**Reason.** The daemon runs on a machine the customer controls (ADR 15 D7). A "no session works"
bit from it is chosen by the very code we would be watching: a miner keeps a fake session busy.
The condition would cost a new call path between Podium and the control plane and add no trust.
Sustained full CPU for hours, plus network patterns, catches the same abuse, and agent workloads
are bursty.

### 5.5 Waiting in jobs

**Decision: no job waits.** A lifecycle job reads its row. It returns at once if `power_desired`
or `generation` moved on. Otherwise it calls the control plane once, with
`Idempotency-Key: <machineId>:<kind>:<generation>` and a 10-second timeout, stores
`operation_ref` (and for create `runtime_ref`) in a short transaction, and ends `done`.

- **The control plane reports the end:** when an operation ends, it calls
  `POST /internal/cloud-machines/operation-ended` (9.2) as the operation's last recorded step. It
  retries with back-off for up to 24 hours. Podium writes `power_observed`, `observed_at` and the
  failure fields, but only if the report's operation id equals `operation_ref`; a stale report
  changes nothing.
- **Reconcile** (`cloud-machine-reconcile`) is a recurring row of the jobs table that the
  background worker runs every 5 minutes. It is not a timer in any process. It exists only in
  workspaces with a `cloud_machines` row. It lists the tenant's runtimes once (`GET /v1/runtimes?tenantId=`). It
  corrects `power_observed` both ways. It marks an operation that ran past its deadline as failed
  (create 10 minutes, the others 5). A runtime unknown to the control plane makes the machine
  failed, "machine lost".
- **Control plane unreachable:** the job fails and is retried with the kind's back-off; nothing is
  marked failed for unreachability alone.
- **Online wins:** a cloud machine whose daemon is online shows as awake, whatever
  `power_observed` says. A lost report therefore never hides a working machine.

**Reason.** Polling every 2 s for up to 5 minutes inside one run would hold one of the runner's
four slots per waiting machine; ten machines waking at once would stall every workspace's jobs
(POD-8458). Ending and re-queueing with a run-after time frees the slot but is still a polling
loop, against the rule "no timers and no polling loops". Facts come up from where they are known
(ADR 15 D1): the control plane knows when its operation ends, so it says so. The 5-minute
reconcile is the safety net, not the path.

### 5.6 Idle sleep under ADR 15

**Decision: the daemon decides.**

- `cloud_machines.sleep_after_minutes` reaches the daemon as the machine setting
  `cloud.sleepAfterMinutes` (`machineSettingSet`, with a revision).
- The daemon judges idleness. A machine is idle when no session is working, no terminal or desktop
  has a viewer, and no command runs. Once it has been idle for that long, the daemon sends a
  durable machine report `idleSleepDue { idleSince, settingRevision }`, once per idle period.
- The machine process that receives the report checks, in one transaction:
  - the machine has a `cloud_machines` row with `power_desired = awake`;
  - the report's `settingRevision` is the current one;
  - no machine command for it is undelivered or running.

  If all hold, it sets `power_desired = asleep`, bumps `generation` and inserts a
  `cloud-machine-sleep` job.
- The sleep job checks the same conditions again before it calls the control plane. If they no
  longer hold, it gives up.
- A command that arrives during the shutdown finds `power_desired = asleep` and wakes the machine
  again (4.6). A command handed over in the last instant before the shutdown ends `unknown` by the
  ordinary command rules.

There is no `machines.idle_since` column and no recurring idle job. The control plane's own idle
policy stays off for Podium machines.

**Reason.** ADR 15 D2 gives activity judgments to the daemon and forbids server timers about
sessions. A server job comparing `idle_since` with the clock would be one: the daemon would send
data up only so that the server decides about that same machine (D2's warning sign). With this
design the daemon decides from a setting the server sends (D1). The server only carries out the
one step a stopped machine cannot do itself: stopping the virtual machine from outside, which D2
already leaves to the server for cloud machines. A customer whose daemon never reports idleness
pays for awake hours, which the control plane measures (D7), and is bounded by the hours limit.

### 5.7 Custody of the backup key

**Decision: envelope encryption with the key-encryption key in a secret store.**

- Each tenant has a data key that encrypts its machines' backups.
- The data key is stored only wrapped, in `runtime_backup_keys` (`tenant_id`, `key_id`,
  `wrapped_key`, `kek_id`, `created_at`, `retired_at`).
- It is wrapped by a key-encryption key that lives in the control plane's secret store (5.9) or
  in the provider's key service. It is never in a database table, beside the backup index or
  anywhere else.

Rotation:

- **The key-encryption key** rotates yearly, and at once on suspicion. Every wrapped data key is
  rewrapped, which is cheap; the backups are untouched.
- **A tenant's data key** rotates every 90 days: new backups use a new key, and old backups
  expire under their retention (30 days), after which the old key row is deleted.
- **Deleting a workspace** deletes its data key rows, which makes any backup copy that remains
  unreadable.

Where the platform encrypts snapshots itself (A, B), its key service holds one key per tenant
with the same rotation (appendix).

**Reason.** A key in a table beside the backup index gives anyone with a database dump both the
lock and the key. A wrapped key is useless without the key-encryption key, which lives elsewhere
under separate access.

### 5.8 The enrollment trust chain

Each hop names who proves what. Per-option details are in the appendix.

1. **Machine to platform.** The machine has no secret. Its identity is asserted by the layer
   below it, which it cannot forge. Where the platform lets the control plane act inside the
   machine, the control plane starts enrollment itself on the machine's behalf. No machine can ask
   on behalf of another. The mechanism per option is in the appendix.
2. **Platform to control plane.**
   - The asker authenticates with a credential the platform issues or signs, never with one the
     image carries (per option in the appendix).
   - The control plane maps the proof to exactly one runtime. Where machines are placed on hosts
     we run, it answers only the host named by that runtime's placement,
     `runtime_machines.host_id`.
   - It refuses a runtime that is already enrolled or older than 15 minutes since boot, unless
     Podium asked for a re-enrollment through `cloud.retry`.
3. **Control plane to Podium.**
   - `POST /internal/cloud-machines/enroll` takes the bearer `PODIUM_CLOUD_CALLBACK_TOKEN`,
     compared in constant time. It is never the token Podium uses towards the control plane.
   - The route is unbound by the edge and requires the callback token. The front (Caddy)
     forwards `/internal/*` to an api process; unlike `/operator/*`, it is not refused at the
     front or by the front guard (POD-9108).
   - Podium answers only for a `runtime_ref` it stored itself, for a pending row of that
     workspace.
4. **Payload in transit.** It travels over the encrypted private network from Podium to the
   control plane, then over an authenticated, encrypted channel from the control plane to the
   machine (per option in the appendix). The second line
   of defence is the payload itself: a single-use code, valid 10 minutes, bound to one pending
   machine id and to the public key whose private half never left the machine. A copy of the
   payload cannot pair any other daemon. The control plane and the platform never store or log
   it.

**Attacks considered:**

- **A stolen image** holds no secret and cannot get a platform proof.
- **Another tenant's machine** cannot name another runtime.
- **A compromised host** can ask only for machines placed on it. Their keys were on it anyway.
- **A leaked callback token** without access to the private network reaches nothing. With access,
  it yields codes bound to keys the attacker does not hold.
- **A restore elsewhere** copies the machine key. Fencing (appendix, C) ensures that only one
  copy ever runs.

### 5.9 Secrets this design introduces

Every secret below lives in the hosted deployment's secret store (the mechanism that holds
`PODIUM_OPERATOR_TOKEN` today) and reaches its process as an environment value. It never goes
into a table, a job payload, a command row, a command file, the image or a log line.

| Secret | Held by | Rotation |
| --- | --- | --- |
| `PODIUM_CLOUD_INTERNAL_TOKEN` (Podium to control plane) | Podium server processes; the control plane | Every 90 days and on suspicion. The control plane accepts a list (`PODIUM_CLOUD_INTERNAL_TOKENS`, current and next): add next, switch Podium, remove the old. POD-7499 later replaces it with per-workspace tokens. |
| `PODIUM_CLOUD_CALLBACK_TOKEN` (control plane to Podium) | the control plane; Podium api processes | Same scheme: Podium accepts `PODIUM_CLOUD_CALLBACK_TOKENS` (two values) during a switch. |
| Platform credentials (per option in the appendix) | the control plane; where we run hosts, each host holds only its own | Every 90 days and on suspicion; short-lived host certificates renew themselves (appendix). |
| GitHub App private key | the platform process that mints tokens | GitHub allows several keys per App: add one, deploy, delete the old. Yearly and on suspicion. |
| GitHub webhook secret | the platform webhook handler | The handler verifies against current and next during a switch; the operator changes it in the App settings, then removes the old value. |
| GitHub App client secret (user sign-in and linking) | the identity configuration | GitHub allows two client secrets; same scheme. |
| Backup key-encryption key | the control plane, or the provider's key service | 5.7 |
| Machine private key | the machine's home disk only | Never leaves the machine; replaced by re-enrollment after a compromise (revoke, then `cloud.retry`). |

Not secrets kept anywhere: pairing codes (hashed rows, 10 minutes), installation tokens (minted
per need, never stored), the join payload (passed through, never stored).

### 5.10 Rollout gate

**Decision: the plan catalog decides.** Cloud machines are available to a workspace when its
effective plan's `limits.cloudMachines` is present (4.11). For the staged rollout:

- no public plan carries it;
- beta organizations get a comped beta plan (`billing_entitlement.state = comped`, POD-8440) whose
  catalog entry carries `cloudMachines` and otherwise the limits of the plan they had;
- general availability adds `cloudMachines` to the public plans.

`cloud.capabilities` answers per workspace: a control plane is configured AND the workspace's
limits carry `cloudMachines`. Client apps hide every cloud machine control otherwise. A workspace
that loses the entitlement keeps its machines, which can only sleep and be deleted.

The gate is per organization (the billing unit), so all its workspaces open together.

**Reason.** It reuses the record that POD-8440 built and the seam that POD-8439 reads. There is
no new table, no server-wide switch, and no second place that decides who may create a cloud
machine.

### 5.11 Tracker outcomes

These are not designed here; this section records what was decided and by whom. All four were
decided by the design session POD-7368 on 2026-12-12:

- **Repository and parent branch of the podium-cloud tasks** (POD-8507, POD-8510 to POD-8515,
  POD-8520, POD-8522, POD-8524, POD-8527, POD-8529, POD-8530). **Decided: no move.** They stay in
  the tracker as they are, as in the other hosted plans; the REPOSITORY section of each brief
  names the repository and branch the lane works in.
- **POD-8516 split.** **Decided: yes.** The removal of 4.12 is POD-8586 (Per-session cloud
  surface removal), an EASY task under POD-6968 that runs after POD-8516.
- **POD-8511 split** (a CI runner with virtualization as its own task). **Decided: only if
  POD-8508 answers C.**
- **POD-8508 answer.** **Decided:** it stays open; the provider spike POD-8507 has not reported.
  This record does not depend on the answer.

## 6. What a member sees

- **Settings → Machines → New cloud machine.** The name is prefilled; size Small, Medium or Large
  (sizes the plan does not allow are disabled, with the reason); Create. Shown only when
  `cloud.capabilities` says so.
- **In every list:** the machine appears at once as Starting, then Online like any machine. It
  carries a cloud mark and its power state: Starting, Awake, Going to sleep, Asleep, Waking,
  Restoring, or Failed with the reason and Retry.
- **Row menu and machine detail:** Sleep, Wake, Delete, and "Sleep after (minutes)". Delete asks
  for confirmation: the disk and everything on it is destroyed. There is no Share item.
- **Pickers** list an asleep cloud machine as "asleep, wakes on start" and end with "New cloud
  machine…". Starting a session there shows "Waking machine" until the daemon is online.
- **Account settings** shows whether GitHub is linked, with a Link button. **Workspace settings**
  (admins) shows the GitHub App installations, with Connect and Disconnect.
- **Refusals** name the limit and the way out, for example: "You already have 1 cloud machine
  awake; your plan allows 1. Put one to sleep first."
- **The phone app** shows the state and offers Wake and Sleep.

## 7. Failure and recovery

| Event | What happens | Shown |
| --- | --- | --- |
| Create or wake fails at the platform | the operation's end report sets `failed` with the code and sentence | Failed, with Retry and Delete; waiting commands keep their own expiry |
| Up for 3 min, daemon never connected | reconcile marks `failed`, `no-connection`, and gives the runtime back | "The sandbox started but did not connect to Podium." `cloud.retry` makes a new runtime |
| No enrollment 10 min after create | reconcile marks `failed`, `no-enrollment` | "The machine did not connect. Retry or delete it." `cloud.retry` re-runs create on the same runtime if it exists, else on a new one |
| Awake per the control plane, daemon offline for 5 min | reconcile inserts one `cloud-machine-reboot` job (control-plane kind `reboot`: guest restart, no disk change; not `reset`) | Waking; if still offline 5 min after the reboot: Failed, "The machine stopped responding." and `power_desired = asleep` |
| Platform lost the machine | the control plane reports `platform-lost` | "The machine's server is unavailable. Restore it from its last backup." with Restore (`cloud.restore`, job `cloud-machine-restore`), then Restoring |
| Quarantined by the operator | reconcile or the end report maps it to `failed`, `quarantined` | "This machine was stopped for review. Contact support." |
| Control plane unreachable | jobs retry with back-off; nothing is marked failed | last known state |
| A report is lost | reconcile corrects within 5 min; an online daemon shows Awake anyway | — |
| Member leaves | machines sleep at once; a `cloud-machine-delete` job is scheduled 7 days later (run-after), unless an admin takes custody | "Owner left the workspace; deleted on <date> unless an admin takes it over." |
| Workspace deleted | the deletion job deletes every cloud machine and waits for all to read `deleted` before removing workspace data; the control plane deletes backups and data keys | — |

## 8. What the operator sees

Control-plane operator routes under `/operator`, served only on the private address, with
`PODIUM_OPERATOR_TOKEN`, and a CLI over them (POD-8527):

- **Lists:** every machine across tenants with tenant, owner, Podium machine id, placement,
  image, state and last operation; capacity and load (under C, per host); failed operations of
  the last 7 days; abuse signals.
- **Actions:** force sleep, force delete, quarantine (network cut, machine stopped and kept),
  lift quarantine, sleep every machine of a tenant, and (under C) drain a host.
- **Audit:** every action needs a reason and is written to `runtime_operator_actions`.
- **Metrics:** create and wake latency, operation failures by kind, awake machines, end-report
  delivery lag, and (under C) per-host free memory.

Workspace-level abuse handling uses the abuse suspension (`workspace_suspensions`, kind
`abuse`), which sleeps every cloud machine of the workspace (4.11).

## 9. Wire contract

### 9.1 Podium to control plane

- **Base and auth:** `PODIUM_CLOUD_API_URL`; header `Authorization: Bearer
  <PODIUM_CLOUD_INTERNAL_TOKEN>`.
- **Tenant:** every route takes `tenantId` (the Podium workspace id, always the bound workspace,
  never a client field). A runtime of another tenant answers like an unknown one.
- **Error body:** `{ error: <code>, message, reason? }`.
- **Errors common to every route:**
  - 400 `invalid_request`;
  - 401 `unauthorized`;
  - 404 `not_found` (unknown runtime, or another tenant's);
  - 503 `unavailable` (the platform cannot answer; Podium retries).
- **Idempotency:** the header `Idempotency-Key` is unique per tenant. A repeat with the same body
  returns the first operation; a repeat with another body answers 409
  `idempotency_mismatch`.

The runtime view returned below:

```
Runtime = { id, tenantId, ownerId, podiumMachineId, size,
  state: provisioning|awake|sleeping|asleep|waking|restoring|failed|deleting|deleted|quarantined,
  failure: { code, message } | null, operation: Operation | null, createdAt }
Operation = { id, runtimeId, kind, status: queued|running|succeeded|failed,
  error: { code, message } | null, createdAt, finishedAt | null }
```

| Route | Request | Answer | Route-specific errors | Called by |
| --- | --- | --- | --- | --- |
| `GET /v1/capabilities` | none | `{ enabled, sizes: [small, medium, large] }` | none | `cloud.capabilities` |
| `POST /v1/cloud-machines` | header `Idempotency-Key: <machineId>:create:<generation>`; body `{ tenantId, ownerId, podiumMachineId, size, displayName }` | 202 `{ runtime, operation }` | 409 `idempotency_mismatch`; 422 `quota_exceeded` `{ reason }` | `cloud-machine-create` |
| `POST /v1/runtimes/:id/operations` | header `Idempotency-Key: <machineId>:<kind>:<generation>`; body `{ tenantId, kind: wake\|sleep\|reboot\|restore\|delete }` | 202 `{ operation }` | 409 `conflict` (kind not allowed in the current state, e.g. wake while deleting), 409 `idempotency_mismatch`; 422 `quota_exceeded` (wake) | the wake, sleep, reboot, restore and delete jobs |
| `GET /v1/runtimes?tenantId=` | none | `{ runtimes: Runtime[] }` (deleted ones of the last 7 days included) | none | `cloud-machine-reconcile` |
| `GET /v1/runtimes/:id?tenantId=` | none | `Runtime` | none | `cloud.retry`'s create job (to reuse a runtime) |
| `GET /v1/operations/:id?tenantId=` | none | `Operation` | none | reconcile, for an operation past its deadline |
| `GET /v1/usage?tenantId=&from=&to=` | none | `{ owners: [{ ownerId, size, awakeSeconds, storedGibDays, machines }] }` | 400 for a range over 400 days | billing's usage job (podium-cloud), not Podium |

Removed from today's surface: the per-session create route (4.12), `POST /v1/runtimes/:id/stop`,
`POST /v1/runtimes/:id/wake` (now operations), `PATCH /v1/runtimes/:id`,
`POST /v1/runtimes/:id/activity` (5.4), the `joinToken` field. The quota routes move under
`/operator`.

### 9.2 Control plane to Podium

- **Base:** the private address of Podium's api processes (`PODIUM_INTERNAL_URL` in the control
  plane's configuration).
- **Auth:** `Authorization: Bearer <PODIUM_CLOUD_CALLBACK_TOKEN>`, compared in constant time.
- **Not public:** the route is unbound by the edge and requires `PODIUM_CLOUD_CALLBACK_TOKEN`;
  the front (Caddy) forwards `/internal/*` to an api process rather than refusing it (POD-9108).

**`POST /internal/cloud-machines/enroll`**

- **Request:** `{ workspaceId, runtimeRef, machinePublicKey }`, where `machinePublicKey` is
  `ed25519:` plus 43 characters.
- **Answer 200:** `{ join: <encodeJoin payload> }`. The envelope carries `serverUrl`, `pairCode`,
  `workspaceId`, `podiumManaged: true`, `name` and the new `machineId`.
  Where the server serves its own daemon release, also `daemon: { version, installerUrl }`: the
  control plane brings the machine to that version before the join (cloud-sandboxes.md 3.5).
- **Errors:** 404 `{}` for everything else: a wrong token, an unknown workspace, an unknown runtime
  or one of another workspace, a machine already enrolled or revoked, a key in the wrong form. 429
  when the owner's mint rate is reached (5 a minute; the machine retries).
- **Idempotency:** none needed. Each call mints a fresh code and deletes the previous unused code
  of that machine.
- **Never logged:** the request body's key may be logged; the answer never is.

**`POST /internal/cloud-machines/operation-ended`**

- **Request:** `{ workspaceId, runtimeRef, operationId, kind, status: succeeded|failed, state,
  failure: { code, message } | null }`.
- **Answer:** 204, also for a stale report (an operation id that is not `operation_ref`) and for
  a repeat.
- **Errors:** 404 `{}` for a wrong token or an unknown workspace or runtime; the control plane
  then stops retrying that report.
- **Idempotency:** by `operationId`. Writing the same report twice changes nothing.

### 9.3 Inside Podium

- **Join and pairing:** `MachineJoinEnvelope.machineId?` and `PairingGrant.enrollMachineId?` /
  `enrollPublicKey?` (5.1).
- **Machine setting** `cloud.sleepAfterMinutes` (scope `machine`).
- **Machine report** `idleSleepDue { idleSince, settingRevision }`.
- **Machine query** `git.credential { protocol, host, path }`. It answers `{ username:
  'x-access-token', password, expiresAt }` or a refusal sentence, and is never logged with its
  answer.

## 10. Names this record fixes

| Kind | Names | Task |
| --- | --- | --- |
| Podium tables and columns | `cloud_machines` (4.3); `machines.credential_kind = 'pending'` and the CHECK (5.1) | POD-8516 |
| Podium commands | `cloud.createMachine`, `cloud.sleep` (was `cloud.stop`), `cloud.wake`, `cloud.delete`, `cloud.capabilities` | POD-8516 |
| | `cloud.setSleepAfter` | POD-8518 |
| | `cloud.retry`, `cloud.restore` | POD-8526 |
| Podium job kinds | `cloud-machine-create`, `-wake`, `-sleep`, `-delete`, recurring `cloud-machine-reconcile` | POD-8516 |
| | `cloud-machine-reboot`, `cloud-machine-restore` | POD-8526 |
| Podium private routes | `POST /internal/cloud-machines/enroll` | POD-8517 |
| | `POST /internal/cloud-machines/operation-ended` | POD-8516 |
| Protocol | envelope `machineId`, grant `enrollMachineId` and `enrollPublicKey` | POD-8517 |
| | setting `cloud.sleepAfterMinutes`, report `idleSleepDue` | POD-8518 |
| | query `git.credential` | POD-8521 |
| CLI | `podium machine-key` | POD-8517 |
| | `podium git-credential` | POD-8521 |
| Credential type | `github.installation` (store "issued") | POD-8521 |
| Plan limits | `WorkspaceLimits.cloudMachines`, catalog `limits.cloudMachines`, limit names `cloudMachines`, `cloudMachinesAwake`, `cloudMachineSize`, `cloudMachineHours` | POD-8523 |
| Control-plane tables | `runtime_machines` (+ `podium_machine_id`), `runtime_operations` (no `secret`), `runtime_quotas`, `runtime_warm_pool`, `runtime_settings` | POD-8510 |
| | `runtime_backup_keys` | POD-8514 |
| | `runtime_usage_intervals` | POD-8524 |
| | `runtime_abuse_signals` | POD-8522 |
| | `runtime_operator_actions` | POD-8527 |
| Control-plane routes | 9.1 | POD-8510 |
| | `GET /v1/usage` | POD-8524 |
| | `/operator/*` | POD-8527 |
| Control-plane operation kinds | `create`, `sleep`, `wake`, `delete`, `restore`, `backup`, `update`, `reset` | POD-8510 |
| | `reboot` | POD-8526 |
| | `quarantine` | POD-8522 |
| Control-plane end step | the call to `operation-ended` | POD-8510 |
| Platform tables | `github_installations` | POD-8520 |
| Secrets and settings | `PODIUM_CLOUD_INTERNAL_TOKEN(S)`, `PODIUM_CLOUD_CALLBACK_TOKEN(S)`, `PODIUM_INTERNAL_URL` | POD-8510, POD-8516, POD-8517 |

## 11. Changes to task briefs

Where this record differs from a brief, the record wins. The differences:

- **POD-8510:**
  - Add the `operation-ended` end step and `runtime_machines.podium_machine_id`.
  - Use one operations route for every kind (9.1).
  - Remove `/activity`, `PATCH`, `/stop` and `/wake`.
  - Accept two internal tokens.
- **POD-8586** (new, split from POD-8516): the removal of 4.12.
- **POD-8516:**
  - The removal of 4.12 moves to POD-8586.
  - Jobs post and end, with no polling (5.5).
  - Columns `operation_ref`, `operation_kind`, `failure_code`; state `sleeping`.
  - The pending credential kind and its CHECK migrations (5.1).
  - `cloud.stop` becomes `cloud.sleep`.
  - Serves `operation-ended`.
  - Refuses `machines.share` and grants on cloud machines (5.3).
- **POD-8517:**
  - The key pair comes first (`podium machine-key`), and the code is bound to it
    (`enrollPublicKey`).
  - The trust root per option is in the appendix.
  - Refusals answer 404 `{}`, rate limits 429.
- **POD-8518:**
  - No `machines.idle_since` column and no `cloud-machine-idle` job.
  - Instead, the setting `cloud.sleepAfterMinutes` and the report `idleSleepDue` (5.6).
  - Acceptance 5 is replaced by "no server clock compares idleness".
- **POD-8521:**
  - The helper answers any repository the owning member can reach (5.2), not only the session's.
  - Delivery to cloud machines only.
- **POD-8520:**
  - Add the per-member permission check and the linked-identity requirement (5.2).
  - Add the App client secret.
- **POD-8522:**
  - The CPU signal no longer depends on Podium (5.4).
  - The `OPEN` paragraph is settled.
- **POD-8523:**
  - "Hold" is now "suspension" (`workspace_suspensions`).
  - Limits go through `WorkspaceLimits.cloudMachines` and the plan catalog (4.11), not through
    server config defaults.
- **POD-8514:** key custody as in 5.7.
- **POD-8526:** the enrollment timeout is 10 minutes, and a failed machine is put to sleep.

## 12. Left out

- Per-session sandboxes: replaced by sessions on a member's cloud machine (4.1, 4.12).
- Other git hosts: the credential type and helper are host-neutral; sources come after launch.
- Previews of dev servers and desktop streaming on cloud machines: general machine features,
  filed when wanted for every machine.
- Memory-preserving pause and starting from snapshots: speed work, measured in POD-8531 first.
- Several regions and data residency: one EU region first.
- Export, import, moving to Podium Cloud: not needed (operator, 2026-12-12).

## Appendix: Per provider option

The provider spike POD-8507 had not reported on 2026-12-12. The entries below come from the
review's estimates and the prototype. The spike's report replaces each "to confirm" item, and
POD-8508's answer selects one subsection.

### A. Managed sandbox service (Fly Sprites; E2B as the alternative)

- **Placement and warm pool:** the provider's. `runtime_warm_pool` stays empty unless the
  provider offers pre-created sandboxes. Cold create and wake times: to confirm.
- **Disk layout and OS upgrade:** one persistent filesystem per sandbox; persistence semantics are
  the provider's (pause/resume or checkpoint). A separate system disk may not exist; the OS is
  then updated in place by the image's update unit at wake, and image replacement means a new
  sandbox with the home directory copied. To confirm: a 2 GiB working copy survives sleep and wake.
- **Backups:** the provider's checkpoints if they are durable and restorable to a new sandbox;
  otherwise a file-level backup of the home directory from inside the machine to object storage,
  encrypted as in 5.7.
- **Network enforcement:** the provider's network policy. Items it cannot enforce (private
  ranges, SMTP ports, rate caps) are listed by the spike and mailed to POD-7368; anything missing
  rules out this option unless the operator accepts it.
- **Enrollment trust root:** the control plane drives enrollment through the provider API with its
  own credential. It runs `podium machine-key` in the sandbox it created, calls Podium's enroll
  route, and writes the payload into the sandbox (an exec or file call). The machine does not ask.
  The trust root is the provider API credential and the sandbox id the control plane got at
  create.
- **Host failure:** the provider's. A lost sandbox is reported `platform-lost`; restore depends
  on the backup choice above.
- **Tasks:** POD-8511, 8513, 8515 are cancelled. One HARD "provider driver" task is filed: the
  driver, persistence, and enrollment through the provider API.

### B. IaaS virtual machines, stopped while asleep

- **Placement and warm pool:** the provider places instances in one region. The warm pool, if
  any, is a few stopped instances built from the current image.
- **Disk layout and OS upgrade:** a root volume from the image and a separate home volume. The OS
  is upgraded at a wake by replacing the root volume with one from the newer image; the home
  volume is kept.
- **Backups:** volume snapshots of the home volume, encrypted with one provider key-service key
  per tenant; the key service holds and rotates it (5.7).
- **Network enforcement:** a network with no peering, security groups denying inbound, outbound
  rules or network ACLs denying private ranges and TCP 25, 465, 587. The instance has no role or
  credential, so its metadata service reveals only its own identity document; that endpoint is
  the one reachable exception to the metadata block. Bandwidth caps come from the instance size;
  the connection rate is measured from flow logs.
- **Enrollment trust root:** the provider-signed instance identity document. The first-boot unit
  reads it from the metadata service and sends `{ document, signature, machinePublicKey }` over
  HTTPS to the control plane's public `POST /v1/enroll`, the one public control-plane route. The
  control plane verifies the signature with the provider's published certificate. The instance id
  must map to exactly one runtime, not yet enrolled, launched less than 15 minutes ago.
- **Host failure:** the provider's. A retired host is handled by stop and start onto healthy
  hardware, and the volumes persist. A zone loss is answered by restoring the home volume from
  its snapshot in another zone (`restore`).
- **Tasks:** POD-8511, 8513, 8515 are cancelled; one HARD "provider driver" task is filed.

### C. Own virtualization hosts (the prototype's sandbox service)

- **Placement and warm pool:** the control plane places a machine on a host with room
  (`runtime_machines.host_id`) and keeps a warm pool of booted spare machines per size
  (`runtime_warm_pool`). Drain moves machines off a host by sleep, then wake elsewhere (POD-8515).
- **Disk layout and OS upgrade:** a system disk from the image and a home disk (POD-8513). The OS
  is upgraded by swapping the system disk at the next wake when a newer image exists. Host kernels
  and the hypervisor are patched by rolling drains (a "sandbox host patch rollout" task, to be
  filed under C).
- **Backups:** the home disk to object storage, encrypted with the tenant's data key; the
  key-encryption key is in the control plane's secret store (5.7). POD-8514.
- **Network enforcement:** the host firewall and traffic shaping (`deploy/podium/network.sh`
  extended), with a signals collector on each host (POD-8522).
- **Enrollment trust root:**
  - The guest asks the guest agent over the per-machine control channel, which no network
    reaches.
  - The host forwards the ask with its own client certificate. The control plane answers only
    if `runtime_machines.host_id` names that host.
  - Control plane to host uses mutually authenticated TLS.
- **Host failure:**
  - The control plane marks a host down after missed heartbeats. Its machines become
    `platform-lost` and can be restored onto another host from the last backup.
  - **Fencing:** a host that returns from down must never start a machine that was restored
    elsewhere. It asks the control plane before starting any machine, and the control plane
    refuses any machine whose placement moved. Two live copies of one machine key would be
    impersonation by our own fleet.
- **Tasks:** POD-8511 to POD-8515 and the patch rollout task; a CI runner with virtualization
  support (possibly split out of POD-8511).
