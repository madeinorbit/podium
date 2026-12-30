# Cloud sandboxes

Status: **binding for the tasks under POD-9323** (2026-12-28). Written by that epic's coordinator on
the operator's order; the operator can overrule any decision. It builds on
[cloud-machines.md](cloud-machines.md) (POD-8506). Where the two differ, this record wins; the
differences are listed in [section 9](#9-what-changes-in-cloud-machinesmd).

The operator's order, 2026-12-28: a new task can select "the cloud" instead of a machine, and runs
in a sandbox on any of our servers. Providers are adapters, like the harnesses: our own first, then
boat.dev. In a sandbox, a task starts with any harness, any credential, any repository and
worktree, as on a person's own machine. No billing yet.

## 1. The idea in one page

- **A cloud sandbox is an ordinary Podium machine, by default one per task.** Agents can also get
  their own, and sub-tasks can share their parent's (3.1). It has a `machines`
  row, a daemon, a worktree and sessions. Everything that works on a machine works in it: chat,
  terminal, files, diff, desktop, moving a session, agents spawning agents.
- **"Cloud" is a place, not a machine.** A person picks it once, in the same picker as a machine.
  No name, no size and no provider to choose first; those are details with good defaults.
- **The start never blocks.** Picking Cloud writes the task, the sandbox and the session in one
  transaction. The task page opens at once and shows what is happening until the agent speaks.
- **It sleeps by itself and wakes by itself.** The disk is kept. A message, a terminal or an agent's
  command wakes it.
- **Work is never lost.** Before a sandbox goes away its unpushed work is saved in Podium, and the
  next message brings it back in a new sandbox.
- **It goes away when nothing uses it any more.** Nobody manages a list of virtual machines.
- **Providers are adapters behind the control plane.** One contract, one conformance suite, one
  folder per provider.

## 2. What we learned from others

| Topic | Amp (orbs) | Capy | Podium |
| --- | --- | --- | --- |
| Choice | executor "New Orb" and a size | Machine menu: "Cloud machine" | "Cloud" is the first row of the machine picker |
| Unit | one orb per thread | one VM per thread | one sandbox per task by default; per agent, or shared by an epic, when wanted |
| While it starts | nothing until the agent runs; a setup log on failure | a terminal per startup entry | named steps with times, on the task, and the reason and Retry on failure |
| Sleep | 5 min without agent work and 20 min without a person | about 2 min | 10 min without work and without a viewer |
| Wake | open, message, portal | message, "Wake machine" | message, terminal, any command, Wake. Reading a chat does not wake |
| Kept while asleep | disk | disk | disk |
| End | deleted after 7 days unused; changes up to 50 MB kept | deleted after 14 days asleep; **unpushed work is lost** | deleted 3 days after the task is done, or after 14 days asleep; unpushed work is always saved first |
| Credentials | GitHub App, secrets by scope | GitHub App through a proxy, secrets | the person's own logins and keys, handed over per session; git through a helper that stores nothing |
| Any harness | its own agent | its own agent | every harness Podium runs |
| Laptop and cloud | no move | no move | the ordinary session move, both ways |

What people complain about elsewhere, and we must not repeat: lost unpushed work, silence while a
sandbox starts, setup that fails without saying why, a sandbox without the person's own logins.

## 3. Decisions

### 3.1 Who shares a sandbox

**One sandbox per task is the default, not a rule** (operator, 2026-12-28). How tightly agents are
packed is a choice at every start:

| Choice | Who runs in the sandbox | Typical use |
| --- | --- | --- |
| `task` (default) | all agents of the task, in one worktree | an agent with its reviewers and helpers |
| `own` | this one agent | risky or heavy work, competing attempts, clashing ports or builds |
| `parent` | a sub-task runs in the sandbox of its parent task, in its own worktree | many small sub-tasks of one epic |
| a named sandbox | whoever is sent there | joining one that already runs |

- **Where the choice comes from**, first answer wins: the start itself; the task; the nearest parent
  task that sets it for its sub-tasks ("Sub-tasks run in: their own sandboxes | this sandbox"); the
  member's default; `task`.
- **Nothing in the rows assumes one task per sandbox.** `cloud_machines` gains `purpose`
  (`sandbox` | `machine`) and `made_for_issue_id` (where it came from, for display only). Who uses a
  sandbox is read from the rows that already say it: tasks and sessions with that `machine_id`.
  There is no unique constraint on the task. A task may have agents in several sandboxes.
- **A sandbox lives as long as anybody uses it** (3.10), and sleeps only when all of them are idle.
- **`own` and git.** An agent in its own sandbox gets its own checkout on its own branch,
  `<task branch>--<short agent name>`, cut from the task's branch as it is now, unpushed commits
  included (branch transfer, POD-8071). When the agent settles or its sandbox ends, its commits are
  brought back to the task's worktree as that branch. Podium never merges them by itself: the
  task's agent or the person does, and both are told the branch name.

As built (POD-9345; `modules/cloud/placement.ts`, `own-checkout.ts`, `agent-branches.ts`):

- The short agent name is the agent's name or program and four characters of its session's id
  (`issue/12-login--codex-3f2a`), so two agents of one program never meet.
- A task's own start with `own` makes the task's worktree in a sandbox that no parent shares; the
  agents added later get their own. There is nobody yet to keep the first agent apart from, and
  its work has to be on the task's branch.
- An agent added in the cloud to a task whose work is on a machine always gets its own: the task
  has no sandbox to join.
- The commits are first saved in Podium, at every settle, and then put on the branch in the task's
  repository. While the task has no worktree or its machine is away, the save waits there. One
  save per agent, replaced only by a newer whole one (`holdCommandFile`, which the saves of 3.10
  can use).
- A branch of that name that somebody else moved or checked out is left alone; the commits get
  `<branch>-2`. The row `agent_branches` holds where the checkout is and what the task has.
- The person reads one comment per agent on the task, kept up to date. The agent that asked gets a
  message at its next turn, else the last agent in the task's worktree.
- `parent` finds the nearest task above that has a sandbox; else the sandbox is made for the task
  that said it (without one, the direct parent), and that task joins it when it starts in the
  cloud. A task above in another member's sandbox is a refusal, not a second sandbox.
- More than 2, 4 or 8 agents in a small, medium or large sandbox start with a warning on the task.
- The member's default is their preference `sandboxes.sandbox`. It never refuses a start.
- **One member per sandbox, always.** Another member's agent on a shared task gets a sandbox of that
  member, by the same rules as `own`: credentials in a sandbox are readable by every agent in it.
  `parent` and a named sandbox are refused across members with that sentence.
- A session without a task gets a draft task, as everywhere.

A named, long-lived cloud machine (`purpose = machine`) stays possible with the same rows; this epic
builds no screen for it. Each sandbox is its own virtual machine with its own kernel.

### 3.2 Choosing the cloud

A placement is a machine id or the word `cloud`, with an optional sandbox choice (3.1). It is accepted wherever a machine is chosen:

- the New task dialog, the start and add-agent menus, the task's agent settings, the phone app;
- `podium issue create|start --machine cloud`, `podium agent spawn … --machine cloud`, both with
  `--sandbox own|task|parent|<id>`, and the assistant tools that take a machine. A coordinating
  agent can therefore decide per delegate;
- a task that is not started yet stores the wish (the task's placement), so it starts there later.

Optional with `cloud`: `sandbox` (`task`, `own`, `parent` or a sandbox's id), `size` (`small` 2 vCPU 4 GB, `medium` 4/8, `large` 8/16; default `medium`)
and `provider` (default: automatic). When several providers are configured, Provider appears
beside Size for new sandboxes. A full provider still accepts starts and queues them. The picker
remembers size and provider. Joining a sandbox uses its existing size and provider.

Admins can drag a provider or press the arrow keys in Settings → Cloud. The synced workspace
preference `sandboxProviderOrder` takes effect on the next start. Providers missing from the
configuration are ignored, and new ones follow in operator order. An empty preference uses the
operator order. Members see this list read-only.

"Auto" stays the person's machines. Auto picks the cloud only when the workspace has cloud
sandboxes and no usable machine for that agent and repository.

### 3.3 One transaction, then steps

A start with `cloud` writes in the start's own transaction: the pending `machines` row, the
`cloud_machines` row with its task, the create job, the issue's machine, and the session with its
planned clone and run. The existing waiting rules do the rest: commands wait in rows for an
offline machine, `ensureRepoOnMachine` plans the clone, the session starts when the clone ends.

A pending sandbox has no inventory. For a `cloud_machines` row whose daemon never reported, the
harness check answers from the image's list of harnesses instead of refusing.

What the person sees is derived from those rows, never stored twice:

| Step | True when |
| --- | --- |
| Starting sandbox | `power_observed` is provisioning or waking |
| Connecting | awake, daemon not online yet |
| Getting the code | the clone is open |
| Signing in | a login copy this session needs is open |
| Starting `<agent>` | the run is open |

A sandbox that is up and has not connected for the first time within three minutes has failed
(`no-connection`): its starts end with "The sandbox started but did not connect to Podium." and
Retry, on every client. Its runtime is given back, and Retry makes a new one. The reconcile job
judges it (`judgeFirstConnection`), so the deadline survives a restart.

Targets: sandbox to daemon online under 20 s from a warm host, under 60 s cold; wake under 15 s.

### 3.4 The provider contract

Adapters live in podium-cloud `packages/sandbox-providers/src/adapters/<id>/`, laid out like
`packages/harness`: a `descriptor.ts` (id, name, capabilities, settings it needs), the adapter, its
tests, a generated registry, and one shared conformance suite every adapter must pass against its
fake platform (and against the real one when credentials are present).

```ts
interface SandboxProvider {
  descriptor: SandboxProviderDescriptor
  /** Free room now, for placement. */
  capacity(size): Promise<{ available: boolean; reason?: string }>
  /** Idempotent by key: a repeat answers the sandbox the first call made. */
  create(request: { key; size; image; labels; limits }): Promise<SandboxRef>
  find(key): Promise<SandboxRef | null>
  inspect(ref): Promise<{ state: 'starting'|'running'|'sleeping'|'asleep'|'failed'|'gone'; failure? }>
  /** A command inside, as root or the agent user, with stdin; never logged. */
  exec(ref, { argv; user; stdin; timeoutMs }): Promise<{ exitCode; stdout; stderr }>
  sleep(ref): Promise<void>
  wake(ref): Promise<void>
  /** Idempotent; also for a sandbox that is already gone. */
  destroy(ref): Promise<void>
  /** Only for providers that stop sandboxes by themselves after a time. */
  keepAlive?(ref, untilMs): Promise<void>
}
```

- The code (`packages/sandbox-providers/src/contract.ts` in podium-cloud) is the exact contract. It
  adds what crash safety needs: `capacity` answers an opaque placement that is recorded before the
  create; `list()` for the reconcile; `retain()` where a provider deletes kept disks after a time;
  failure codes that say whether anything was made (`no-capacity`, `provider-refused`,
  `provider-unavailable`, `sandbox-gone`, `sandbox-not-running`); and a deployment id on every
  sandbox, so a test deployment never touches another one's sandboxes.
- The control plane's durable operation worker is the only caller. Steps are recorded, so a crash
  never makes two sandboxes.
- **Placement** walks the workspace order (§3.2) and takes the first with room. A create
  that fails for capacity moves on to the next one. A sandbox never changes its provider.
- **Several hosts of our own** are one provider (`cloudkin`) with a host list. It places by free
  memory and disk, and a sandbox stays on its host.
- Adding a provider means one folder and its settings, and no change in Podium, the control plane or
  the clients.

### 3.5 Enrollment through exec

The image holds no secret. After `create`, the control plane drives the enrollment itself, the same
way for every provider: `exec podium machine-key` prints the public key; it calls Podium's
`POST /internal/cloud-machines/enroll`; it passes the answer to `podium join-config` on stdin. The
trust root is the provider credential and the ref the control plane got from `create`. The rest is
cloud-machines.md 5.1 and 5.8. A wake needs no enrollment.

**Any image starts** (POD-9490). A release that raises the daemon wire used to stop every new
sandbox until the images were rebuilt: the live directory refuses a daemon below the wire window,
and a machine that never paired cannot update itself.

- The enroll answer names the daemon release this server serves: `daemon: { version, installerUrl }`.
  When the sandbox's Podium is another version, the control plane installs that one before the join,
  with the installer the image recipe uses (`<origin>/updates/daemon/install.sh`, signature checked).
- It does so for any other version, not only another wire. The daemon would update right after the
  join anyway, and restart in the middle of the code download.
- The installer runs in a home of its own. Only a complete Podium of the right version is swapped
  in, by renames, so a cut at any point can be repeated. `~/.podium`, with the machine's key and the
  managed agents, is not touched.
- A sandbox that is current runs no further command: its version comes with its key.
- After two failed installs the sandbox joins with what it has. Within the wire window it updates
  itself as before; below it, the deadline of 3.3 ends the start.
- **Not chosen: an update grant for a machine that is enrolled but not paired.** A machine checks a
  deployment's release with the key it pins when it pairs. Before that every existing image refuses
  the grant, so it would help only images made after such a change.
- Left open: a release that switches between a sandbox's enrollment and its first connection. That
  start ends at the deadline, and Retry works.

### 3.6 Image

One recipe (`sandbox-image/` in podium-cloud) provisions any Debian or Ubuntu system: the Podium
daemon of the deployment, every harness Podium can install unattended, git, gh, common toolchains,
Docker, Chromium, the first-boot unit. Our own hosts bake it into a disk image; boat.dev bakes it
into a saved snapshot. The recipe has a version; the control plane creates only from the current
one. Its Podium may be older than the server's (3.5): that costs a new sandbox one download, so
images are still rebuilt after a release, but nothing waits for it. The daemon updates itself
afterwards like any daemon.

### 3.7 Credentials: any harness, any login

The rule is the person's own logins and keys, only in the person's own sandboxes.

- **Vault credentials** (API keys, Claude token, ChatGPT plan, OpenRouter, …) are handed to a
  session at its start, as on any machine.
- **Logins on the person's machines** are brought by a job of their own, never as the whole login.
  The session waits for it instead of starting signed out.
- A login must never break its source. The table below settles it per harness (POD-9336).
- If nothing usable exists the start does not fail silently: it waits, and the task says which
  sign-in is missing and offers it (the existing sign-in flow, in the sandbox). The sign-in starts
  the agent.

**The rule.** Where a vendor's refresh token works once, two machines holding it means one of them
is signed out at the next refresh. So a refresh token never leaves the person's machine. A sandbox
gets one of:

| Way | What the sandbox gets | Why the source stays signed in |
| --- | --- | --- |
| `access-token` | the login without its refresh token | it can use the account until the access token ends and has nothing it could renew with; using an access token does not spend it |
| `keys` | the API keys of the login file | a key does not change by use |
| `sign-in` | nothing; the person signs in inside the sandbox | it is a login of its own at the vendor |

This holds for any number of sandboxes at once: each has only something that can be used, never
something that can be spent.

| Harness | Signed in by | Refresh token | Way in a sandbox | Also, per session from the vault |
| --- | --- | --- | --- | --- |
| Claude Code | `~/.claude/.credentials.json` (macOS: Keychain), account in `.claude.json` | works once ("the exchange replaces it", Claude Code environment variables) | `access-token`, about 8 hours | Claude token (one year), API key |
| Codex | `~/.codex/auth.json` | works once (`refresh_token_reused`; OpenAI: "Do not share the same file across concurrent jobs or multiple machines") | `access-token`, until the token's own end, in the mode `chatgptAuthTokens`, which Codex neither renews nor withdraws at logout, with `last_refresh`, without which it sends no login | ChatGPT plan (a login of Podium's own), API key |
| Grok | `~/.grok/auth.json` | renewed by OIDC; xAI does not say whether the old one survives, so it counts as working once | `access-token`, about 6 hours | none today |
| OpenCode | `~/.local/share/opencode/auth.json`, one entry per provider | API keys and OAuth logins side by side | `keys`; it also runs with no login | API keys |
| Pi | `~/.pi/agent/auth.json`, one entry per provider | API keys and OAuth logins side by side | `keys`, except a key that is a command | API keys |
| Cursor | `~/.config/cursor/auth.json` (macOS: Keychain) | not documented | `sign-in` | none today |
| Antigravity | system keyring, or `~/.gemini/antigravity-cli/` | one Google grant for all copies: withdrawing any token of it ends every copy | `sign-in` | Gemini API key |

Each adapter declares its way (`inventory.sandboxLogin`) and how the copy is made
(`credentials.sandboxCopy`): from the fields it needs, never by deleting some, so a field a vendor
adds later stays behind. The sandbox refuses to install anything that holds a refresh token. A test
runs this for every harness that copies.

Measured on 2026-12-28 with made-up tokens in empty folders against a local server: Claude Code
2.1.358 works from such a copy, asks for no new token even when its token has ended, and after a
401 reads the newer file in the same process. Codex 0.180.0 calls such a copy signed in, asks for
no new token, and withdraws nothing at `codex logout`; with the same file in its ordinary mode it
did. That a running Codex reads the newer file after a 401 is from its source, not measured.

The first real Codex start failed all the same (POD-9360): "signed in" is not "sends the login".
Without `last_refresh` in the file Codex sends requests with no token, gets a 401 and quits within
seconds. With the field it works, also with an `id_token` that ended days ago, which is the usual
case. Grok 1.0.100 sends its key from a copy; besides the key and its end it needs `auth_mode`,
`create_time` and `user_id`. Measure a copy by what reaches the server.

**Which login a session uses**, first answer wins: the credential it names; the member's default
for the harness; a login the sandbox holds already; the member's one subscription in the vault; a
copy of the login on one of the member's machines, by the table; the sign-in. An API key is never
picked for a member who chose none, because that starts billing. With several accounts the start
fails and asks to choose. One sandbox holds one login per harness; a second account of the same
harness needs a vault credential or a sandbox of its own.

**Waiting.** The start's run is created by the end of the copy (`start_waits_on`, as for a clone),
and only the session's own harness is awaited. A copy that fails three times ends the start with a
sentence. The synced session says `startWait: 'signing-in'` or `'sign-in'`.

**Staying signed in.** The copy's own job row is due again 30 minutes before the token ends and
brings the newer one, which the harness reads from its file. It parks while the sandbox sleeps or
nobody uses the harness there, and is looked at again on connect; a session that wakes with an
ended token waits for the next one. The limit of `access-token`: the person's machine must be
connected, and its own harness must renew the token. Podium never renews it, because that
would spend the refresh token behind the harness's back. When the token is about to end, the
machine lets the installed harness list its models once: Codex and Grok renew their login there,
in the person's own file and under their own lock. Where that brings nothing newer (Claude Code
has no such command), the start says to use the harness there once. A sandbox that reports itself
signed out some minutes after a copy gets another one. Who needs agents to run for days without
a machine of their own adds a Claude token or a ChatGPT plan to the vault.

**A start that fails.** An agent that ends with an error of its own within 30 seconds of its start
is a failed start, and the last error its terminal showed is the reason the session gives.

**Consent.** Picking "Cloud" is it (section 9): only to a sandbox of the same member, only by the
table. A login the member turned off for their machines is not taken unless named. The picker's
sentence is `sandboxLoginSentence(descriptor.sandboxLogin, label)` from `@podium/model`. The full
copy between a person's machines (`login.export`) refuses a sandbox as target and as source.

**The end.** A deleted sandbox takes its disk with it, copies and sign-ins included; a copied
access token ends by itself within its table row's time. Podium does not run the vendor's sign-out:
nobody has shown that it ends only that one login, and it must never end the person's own.

**Settings in a sandbox.** Podium supplies the session's tool mounts, task instructions, agent
profile, hooks, permission mode, model and theme as on any machine. In Settings → Cloud, a member
can also turn on **Bring my agent setup to my sandboxes**. It starts off. The list there shows
the saved files and MCP servers and why anything was skipped.

Each adapter names the files and settings it accepts. These include home instructions such as
`CLAUDE.md` and `AGENTS.md`, skills, agents, commands and rules. Passive documents from plugins go
into the corresponding standalone folders. Executable plugins, hooks, automatic shell commands,
linked files and credentials stay behind. Only selected settings and simple HTTPS MCP endpoints
travel. A server with an embedded secret is listed as **needs its secret**. The source checks
the outgoing text for secrets and leaves out a file on a match. The sandbox checks again.
Limits are 128 KiB per file, 512 files and 2 MiB per bundle.

Opting in or connecting a computer triggers one check. The worker checks every five minutes
only while the member has a sandbox or had one in the last seven days. Creating a sandbox
restarts those checks. The worker prefers the previous source while online, among the member's
own non-cloud machines. One encrypted, versioned copy per member lives
in the workspace's file storage. The workspace vault holds its key. A sandbox can therefore wake
while that computer is off. On connection and before launch the worker checks the sandbox's
receipt and sends a newer version. A start waits at most two seconds for setup. A late copy is
available to the next session. Updates preserve local edits. Turning the switch off removes the
saved copy and stops delivery. Files already installed remain until the sandbox is deleted.

### 3.8 Git: any repository

In a sandbox, git and gh get credentials from one helper, `podium git-credential`. It asks the local
daemon, which asks the server (`git.credential`), and nothing is written to disk, rows or logs. The
server answers from the first source that works for the member and that repository:

1. the workspace's GitHub App installation (built in POD-8520), limited to that one repository;
2. a git credential in the member's vault (a token for a host);
3. a git login on one of the member's own machines, when the member allowed it for their sandboxes.
   The machine is asked per request over the encrypted link.

An SSH address (`git@host:owner/name`) is fetched over HTTPS in a sandbox. The commit author is the
member: the git identity of one of their own machines when one is online, else the name and address
of their account. Without any source, a public repository still works; a private one says which
connection is missing, and where to add it.

**As built** (POD-9341). The daemon asks with the server call `gitCredentialRequest`, the shape of a
session's start material, because a machine query only goes from the server to a machine. The machine
setting `sandbox-git` makes a daemon write a git config of Podium's own (included from the user's)
and put a `gh` in front of the real one that gets a token for that one run. The third source is off
until the member turns on "Use the git logins of my machines in my sandboxes" in Settings,
Cloud. Code: `apps/server/src/modules/sandbox-git/`, `apps/daemon/src/sandbox-git/`,
`apps/cli/src/git-credential-cli.ts`.

**Threats, and what answers them.** The agent in a sandbox runs code and reads text from anywhere,
so it is treated as someone who may try to collect logins.

| Threat | Answer |
| --- | --- |
| A machine that is no sandbox, or another member's, asks | The machine is the link's, never a field. It needs a `cloud_machines` row that is not being deleted, and an active custodian; only that member's sources are read. Checked again after a source answered. |
| The agent asks a member's laptop for a login that is not git's (a browser keychain answers any https host) | A machine is asked only for a well-known git host, or the host of a repository Podium knows on one of the member's own machines. A repository a sandbox registered does not count. |
| The member never meant to lend their laptop's login | Their own switch, off by default, read before and after each question. An agent cannot set it: settings are not on the agent relay. |
| The agent reads the login it was given | It can, as on the member's own machine (section 6). The App's token is for one repository and about an hour; for the others, the token's own rights are the limit, and the form says to keep them small. |
| A line break in an address adds an attribute of its own to git's protocol | Host, path, user name and password are refused with control characters at every step, and only `https` is answered. |
| A token reaches the wrong host | A login is asked for one host. The `gh` wrapper gives the token for that host only, and never uses a host that is not GitHub. |
| A login on the way | Asked and answered only over links that may carry a login file; the frames are logged by type. The socket in the sandbox opens for the daemon's own user only and is no port. |
| A login left behind | No cache, row, command file or log holds one. Helpers that store are switched off in the sandbox. Each grant and refusal is a credential event that names the source and the repository. |
| Git waits for a user name nobody types | A refusal tells git to stop, with the sentence on stderr. |

### 3.9 Sleep and wake

- The daemon judges idleness (cloud-machines.md 5.6): no session of any task in it working,
  nothing running that an agent waits for, no terminal, desktop or preview viewer. After 10 minutes (setting, 5 to 240, or
  "while the task is open") it reports, and the server puts the sandbox to sleep.
- A new command for an asleep sandbox wakes it in the same transaction. Reading the chat, the diff
  or the files list Podium already holds does not.
- A provider that stops sandboxes on its own timer is kept alive while the sandbox is wanted awake.
- A session in a sleeping sandbox reads "Asleep", never "Offline", and its composer stays usable.

### 3.10 The end of a sandbox

A sandbox ends when its last user does. A user is an open task placed in it, or a session in it that
is not ended. The first row below applies when the last one goes.

| Event | What happens |
| --- | --- |
| The last task or agent using it is done | sleep at once; delete after 3 days |
| A task or agent in it is reopened or messaged before that | wakes, nothing lost |
| 14 days asleep | delete; the task shows the date in the last 3 days |
| "Delete sandbox" | says what is unpushed, saves it, deletes |
| Message after deletion | a new sandbox is made, the saved work and the conversation are restored |
| Member leaves, workspace deleted | deleted with the person's or workspace's data |

**Saving work.** Before every sleep and before a delete, the daemon saves what is not on the origin:
unpushed commits and uncommitted changes of every worktree in it, one save per branch, as a git bundle in the workspace's file storage (the
branch-transfer mechanism of POD-8071). A delete waits for a saved or clean state; if the sandbox is
lost, the save of its last sleep is used. The transcript is already in Podium.

**As built** (POD-9333). The save is part of the clean stop (`cloud.prepareSleep`): the daemon looks
at every repository whole, before the sessions stop and once more after it, and sends only what the
server does not have. A save that fails keeps the sandbox up.

| Saved | As |
| --- | --- |
| commits no origin has, of every local branch and a detached HEAD | a git pack against the origin's default branch, never against the task's own branch there: that one may be moved or deleted after a merge |
| files not committed, untracked ones too, deleted ones as deleted | one marked commit on top; they come back not committed, as they were |
| the stash | its commits, stored again in order |
| each conversation | the harness's own file and the files beside it (Claude Code, Codex, Pi) |

- One save per branch, at most 64 MB. Above that the largest files that are not committed are left
  out **by name**, like files git cannot read and a repository inside the worktree. A branch whose
  commits alone are larger keeps its save before, and that sandbox is never deleted by itself.
  Ignored files are not saved.
- `saveProblem`, `savedAt` and `deleteAt` are on the synced `cloudMachine` record;
  `cloud.deletePreview` names tasks, agents and unsaved work before a delete.
- **A delete** of a sandbox that ran since its last save stops it cleanly first, waking it when it
  went to sleep without a save. One that does not answer for ten minutes goes with its last save
  when a person asked for the delete. Podium's own delete is then given up: the sandbox sleeps on,
  says why, and is tried again a day later.
  When the save fails, the sandbox is kept and says why; `cloud.delete` with `withoutSaving` skips it.
- **The return keeps the machine's identity.** While a task or a session could come back to it, a
  deleted sandbox stays its member's machine, without a key, a runtime or a place in the plan's
  machine count, so its chats can still be read, renamed and written to. The next use wakes it like
  a sleeping one, and no task, session or save has to be moved. When nothing is left that could come
  back, the machine is revoked and the saves go.
  The clone, the saves and the conversations go in before any run is created. The task gets one
  comment that says from when the work is and what is not in it.
- A session whose harness keeps no file of its conversation (OpenCode, Grok, Cursor, Antigravity)
  goes on in a new one. It is given the end of the old one and `podium session read` for the rest.
- A sandbox its provider lost counts as deleted, and comes back the same way.
- Until the work is back, a move of the chat and an agent with a checkout of its own are refused with
  the way out: write to the task's agent first.
- Tidying up after a task (parking, removing a session, freeing a worktree) wakes no sandbox. A
  worktree in a sandbox nobody uses is not removed before the sandbox.
- When the last agent and task moved away, nothing can come back to it, and it is deleted at once.
- Code: `apps/daemon/src/sandbox-work/`, and `saves.ts`, `end.ts` and `return.ts` in
  `apps/server/src/modules/cloud/`.

### 3.10a Moving a chat that has no worktree

A draft sits in the project folder itself. It moves like any other session, both ways (POD-9482).
The project folder keeps its branch, commit and files on **both** machines; a move never resets one.

| In the source's project folder | On the target |
| --- | --- |
| nothing uncommitted, no commit that neither the origin nor the target has | the agent goes on in the project folder there; its task has no worktree |
| work | a new worktree on a branch of its own, both recorded on the task as after a start. A name somebody else uses gets `-2` |

- **Whose files.** In a sandbox that only this agent uses, everything goes along: files, other local
  branches with unpushed commits, and each stash as a branch. Any other project folder may hold
  somebody else's changes. From there go the commits, and of the uncommitted files only those that
  the agent's own edit tools wrote, read from its conversation. The rest stays, and the result names
  it (`notice` of the `session.handoff` record; both apps show it until it is dismissed). A file the
  agent wrote only through a shell command counts as the rest.
- **What cannot move says so in the menu:** a harness that cannot travel, an agent without a
  conversation, a folder in no known repository, a repository whose origin is a folder.
- **Refused before anything is written:** a target whose copy of the repository has a folder as its
  origin. Nothing says that it is the same repository, and a second clone would not be the folder
  the person works in.
- **A full disk** (`disk-full`) ends the move with that sentence. The target checks for 64 MB before
  the agent is stopped; when space ends later, the agent goes on at the source.
- Code: `apps/daemon/src/base-checkout-move.ts`, `apps/server/src/modules/sessions/handoff/`.

### 3.11 Project setup

A project can carry `.podium/setup` (run once after the clone, 20 min limit) and `.podium/resume`
(run after each wake, 10 s limit), plus environment values with workspace and personal scope. Output
goes to a log the task links. A failed setup does not stop the agent: the agent is told, and the
task says "Setup failed" with the log.

### 3.12 Limits

Without billing, the plan catalog's `limits.cloudMachines` still says who may use sandboxes and how
many may be awake. At the limit a start is accepted and waits: "Waiting for a free sandbox (3 of 3
awake)", with "Put one to sleep". The control plane's quotas are the safety net.

## 4. What the person sees

- **Picker:** `Cloud · own sandbox` first, with a cloud mark; then the machines. The pill reads
  "Cloud". The second line offers the size and, only
  where there is a real choice, the sandbox: "This task's sandbox · Its own" when adding an agent,
  "Its own · Shared with <parent task>" for a sub-task. A task with sub-tasks has the setting
  "Sub-tasks run in".
- **Task while it starts:** the steps of 3.3 in one quiet line under the title, with elapsed time.
  The first prompt is already in the chat. The composer works.
- **Failure:** the step that failed, one sentence why, Retry, and "Run on a machine instead".
- **Sandbox chip** on the task and its sessions: Cloud, with Running, Asleep, Starting or Failed. When
  more than one task or agent shares it, the chip says so ("Shared by 4") and lists them. Its menu:
  Open terminal, Put to sleep or Wake, Size, Move to a machine…, Delete sandbox (names every task
  and agent that would lose it).
- **Machines settings** do not list task sandboxes among the machines. Settings → Cloud shows them
  in one table (task, state, size, provider, last used), the default size, the sleep time, git
  connections, and the provider order.
- **Phone:** the same picker row, chip, and Wake and Sleep.

Words: "Cloud" for the place, "sandbox" for the thing. Never "runtime", "VM" or "provision".

## 5. Contract between Podium and the control plane

As cloud-machines.md section 9, plus:

- `POST /v1/cloud-machines` body: `purpose: 'sandbox' | 'machine'`, `provider?: string`,
  `providers?: string[]`, `labels: { issue?: string }`. A named provider wins. The list is the
  workspace preference for automatic placement. Older control planes that explicitly reject
  that field receive the same request without it under the same idempotency key.
- `Runtime` gains `provider: string` and `imageVersion: string | null`.
- `GET /v1/capabilities` gains `providers: { id, name, sizes, available, reason? }[]` and
  `image: { harnesses: string[] }`.
- `POST /v1/runtimes/:id/keep-alive { tenantId, until }`: only the control plane's own reconcile uses
  it for providers with timers; Podium does not call it.
- Failure codes add `no-capacity`, `provider-unavailable`, `provider-refused`.

## 6. Security

- Each sandbox is a VM. Outbound: the public internet. Blocked: private, link-local, CGNAT and
  metadata ranges, other sandboxes, the host, and outbound mail ports. Inbound: none.
- Provider credentials live only in the control plane. Exec input and output are never logged.
- A sandbox holds the credentials of one member; the agent in it can read them, as on that member's
  own machine. That is why a sandbox is never shared between members.
- Operator tokens and private names never enter this repository.

## 7. Where the code lives

| Part | Repository |
| --- | --- |
| Task placement, rows, lifecycle, enrollment, git helper, clients | podium (this one) |
| Control plane, provider adapters, image recipe, deployment | podium-cloud |
| Our own sandbox host service (Rust), SDK, host setup | cloudkin, `services/sandbox` |

The host service was copied between two products and changed in both. cloudkin now holds the one
merged copy; other repositories use it through its API or SDK and do not copy it again.

## 8. Order of work

1. Merged host service in cloudkin; provider contract with the `cloudkin` adapter; image recipe.
2. Cloud placement and enrollment in Podium; login and git credentials; the picker and the steps.
3. Deployed on the hosted service: a real task in a real sandbox on our own hosts.
4. boat.dev adapter; sleep, wake, saving work, the end of a sandbox.
5. Project setup, Settings → Cloud, phone. Full test on both providers.

## 9. What changes in cloud-machines.md

- 4.1: "Not per session" stands, is replaced: the unit is a choice (3.1), one task by default; still never shared by two members.
- 4.5 and appendix C: enrollment is driven through the provider's exec for our own hosts too.
- 4.8 and 5.2: two more git sources after the GitHub App.
- 4.9: login copies do run for sandboxes of the same member (operator, 2026-12-28).
- 5.10: until billing exists the operator turns cloud sandboxes on per organization.
- 6: the screens are section 4 here.
