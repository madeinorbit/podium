# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

**Chats you can rely on: Podium keeps every conversation itself and tells you correctly what each agent is doing. Also new: a reworked phone web app.**

### Added
- **Chats that stay readable when the machine is off.** Podium now shows chats from your server, which also keeps their images and the full output of commands. Older chats are copied over in the background.
- **Work waits for an offline machine.** In the web app, press "Start work" on a task whose machine is off: the task says what it waits for, and the agent starts by itself when the machine is back, up to a week later.
- **A shell on the phone.** Open the shell of a task's folder from the chat, task and flight deck menus.
- **More for headless agents** (Settings → Labs). The chat shows their thinking and the answer while they are being written, on the phone too. When Codex asks to use a tool, allow or decline it right there.
- **The `podium` command on every machine.** Sign in once with `podium auth login`, and it works on machines that are only connected to your server.

### Changed
- **Agent status you can trust.** Working, Waiting, Idle, Needs you and Error now mean the same on every screen. Waiting means that only a timer or a background command is left, or that a start waits for its machine; an open session shows what its agent is doing right now.
- **The phone web app is reworked:** Work, Tasks, chat, task page, terminal and Settings, with larger touch targets and errors that say what to do.
- **HTML artifacts just work.** Pages with their own scripts, links to other pages, charts or web fonts now run in the viewer, on desktop, web and phone. `podium issue artifact --add page.html` also attaches the files the page needs. Pages may load code and fonts from public CDNs.
- **Moving your server to another computer** has no 512 MB limit any more, and machines that were offline during the move find the new server by themselves.

### Removed
- **Superagent**, with its panel, chats and settings. Start a normal agent instead.
- **Telegram** (use the ntfy app instead, or notifications in your browser; the Mac app cannot show them yet) and **Shipping**, a Labs feature (merge from the agent's offer or in the phone web app instead).

### Fixed
- **Long chats** scroll much more steadily, without gaps or blank rows between messages.
- **Claude's short progress updates** show in the chat again.
- **Large screenshots** no longer cut off a Claude chat without an error.
- **Messages to Claude** are no longer marked as unconfirmed although they arrived, and are never typed into one of its open questions, which could compact the conversation.
- **Starting a task while an agent creates one** in the same project no longer fails.
- **A link to a chat** opens that chat, also when another one was open before.
- **Stop right after sending** stops the agent. Before, the chat could look stopped while the agent worked on.
- **Continue and auto-continue** work again for a terminal session that stopped on an error.
- **A chat moved to another machine** can always be moved back. Podium 0.4.0 could refuse this for good.
- **A stopped session whose folder was deleted** starts again, in the task's worktree or the project folder.
- **Teams:** members can no longer read the questions of another member's private session, or move that session to a task of their own.
- **"Open in browser"** shows an artifact in any browser without a sign-in. The link works for 12 to 24 hours, for everyone who has it.
- **Desktop app:** downloads no longer replace Podium with the file.
- **Linux desktop app** (experimental): it now starts on Ubuntu 24.04 too. Older systems are not supported.
- **Windows desktop app** (experimental): terminals open on a fresh Windows without installing anything else. Ctrl+C stops the running command.

### Upgrading from 0.4.0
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
- **Going back to 0.4.0.** Restore the pre-update database, clear a few files on every machine, and reinstall with `--version 0.4.0`; changes made on 0.5.0 are lost. Follow the [rollback steps](docs/data-and-upgrades.md#going-back-to-040).

## [0.5.0-edge.5] - 2026-12-31

## [0.5.0-edge.4] - 2026-12-31

## [0.5.0-edge.3] - 2026-12-31

## [0.5.0-edge.2] - 2026-12-31

## [0.5.0-edge.1] - 2026-12-31

## [0.4.0] - 2026-12-04

**Podium for teams: several people on one server, each with their own sessions, credentials and machines. Also new: Podium installs harnesses for you, and much less resource usage and faster starts.**

### Added
- **Several people on one server.** Invite members under Settings → Members. Tasks are shared, and each has one assignee. Sessions, mail and usage belong to whoever started them. Admins manage roles, removals and password recovery.
- **Credentials.** Settings → Credentials holds your API keys and subscriptions, including ChatGPT plans for Codex. Share one with everyone or chosen people, see which credential each session runs on, and switch it there.
- **Podium installs your agents.** Codex, Grok, OpenCode, Pi, Cursor and Antigravity can be installed and kept up to date by Podium, without touching your own installs.
- **Context gauge** with one-click compaction, a list of your sign-ins under Settings → Account, and `podium uninstall`.

### Upgrading from 0.3.1
- **Signing in from another computer needs HTTPS.** Plain-HTTP addresses other than `localhost` stop working; run `podium setup` to choose Tailscale, Cloudflare Tunnel or your own proxy. Machines connecting over plain `ws://` get no credentials, and are refused after February 2027.
- **Stored keys move into an encrypted vault.** Back up `~/.config/podium/vault-default.key` separately.
- **The first start takes longer** and needs free disk of about 2.5× `podium.db`; with less, the update stops and 0.3.1 keeps running.
- **Going back to 0.3.1.** Restore the pre-update database, clear the conversion markers, and reinstall with `--version 0.3.1`; changes made on 0.4.0 are lost. Follow the [rollback steps](docs/data-and-upgrades.md#going-back-to-031).

## [0.4.0-edge.4] - 2026-12-04

## [0.4.0-edge.3] - 2026-12-04

## [0.4.0-edge.2] - 2026-12-03

### Upgrading from 0.3.1
- **Going back to 0.3.1.** Restore the pre-update database, clear the conversion markers, and reinstall with `--version 0.3.1`; changes made on 0.4.0 are lost. Follow the [rollback steps](docs/data-and-upgrades.md#going-back-to-031).

## [0.4.0-edge.1] - 2026-12-03

**Podium for teams: several people on one server, each with their own sessions, credentials and machines. Also new: Podium installs harnesses for you, and much less resource usage and faster starts.**

### Added
- **Several people on one server.** Invite members under Settings → Members. Tasks are shared, and each has one assignee. Sessions, mail and usage belong to whoever started them. Admins manage roles, removals and password recovery.
- **Credentials.** Settings → Credentials holds your API keys and subscriptions, including ChatGPT plans for Codex. Share one with everyone or chosen people, see which credential each session runs on, and switch it there.
- **Podium installs your agents.** Codex, Grok, OpenCode, Pi, Cursor and Antigravity can be installed and kept up to date by Podium, without touching your own installs.
- **Context gauge** with one-click compaction, a list of your sign-ins under Settings → Account, and `podium uninstall`.

### Upgrading from 0.3.1
- **Signing in from another computer needs HTTPS.** Plain-HTTP addresses other than `localhost` stop working; run `podium setup` to choose Tailscale, Cloudflare Tunnel or your own proxy. Machines connecting over plain `ws://` get no credentials, and are refused after February 2027.
- **Stored keys move into an encrypted vault.** Back up `~/.config/podium/vault-default.key` separately.
- **The first start takes longer** and needs free disk of about 2.5× `podium.db`; with less, the update stops and 0.3.1 keeps running.

## [0.3.1] - 2026-11-06

### Fixed

- Fixed update failures in rare configurations.

## [0.3.1-edge.2] - 2026-11-06

### Fixed

- Restore macOS Codex transcript recovery when native hooks are missing or not yet trusted, and install hooks using the same verified Codex installation used to launch the session.
- Include all registration, retained-client recovery, bundled startup rescue, ownership-state and server-shutdown fixes from 0.3.1-edge.1.

### Testing

- This edge build includes the macOS Codex hotfix from commit 4543f1c2f. Packaged macOS agent acceptance and the full signed-update-after-rescue journey remain under verification.

## [0.3.1-edge.1] - 2026-11-06

### Fixed

- Desktop clients register automatically after sign-in so their companion runtime can receive managed updates, while preserving the installation identity and client-only role.
- Retained clients recover rejected credentials through a fresh verified sign-in. Expired pairing attempts stay bounded, and concurrent config changes are preserved.
- A newer matching-channel desktop bundle can rescue an older companion runtime at cold start, with checks that protect active updates, pinned targets, identities and data.
- Claiming desktop update ownership no longer stops the companion respawn monitor or shares the shutdown flag.
- Server shutdown waits for the turn reaper before draining the database scheduler, preventing a shutdown error.

### Testing

- This edge build is published for testing. Targeted component and combined Rust/server checks passed; the final combined lean gate, signed update after rescue, and macOS GUI lifecycle checks remain incomplete.

## [0.3.0] - 2026-11-05

**One flight deck for the whole mission, a calmer chat, and a server that uses far less memory.**

### What's new

- **Flight deck.** A task's deck now shows the whole mission in one view: its phases, every task and its state, who is working on what, what is blocked and by what, and the proposals that wait for you. Done work stays visible. Toggle it with ⌘B. The right sidebar moves to ⌥⌘B.
- **A calmer chat.** Tool runs and notes fold into quiet one-line rows, with the time in the margin. Mail between agents shows as "Note to …" cards, and compaction summaries show as quiet notes.
- **A calmer workspace.** The sidebar lists only your tasks, grouped by repository, on web and phone. Markdown opens in a full-height reading view with an outline and reading progress.
- **Less memory, faster start.** The server no longer keeps a copy of all your data in memory. In our benchmark of a large workspace it used about 330 MB instead of about 1.2 GB, memory stopped growing with the data, and it started 8–52% faster.
- **More reliable updates.** Large update downloads no longer fail when a machine pauses, and no update step can wait forever.
- **And more.** Select text in a reply or a review finding to quote it in your next message, fullscreen fixes on Macs with a notch, Codex questions in the question card, and many smaller fixes.

### Upgrading from 0.2.0

- Podium backs up your database automatically before migrating. Rolling back means restoring `~/.podium/podium.db.backup-vupdate-*`.
- Every client reloads once on first connect. Nothing is lost.
- The text of each issue's "design" and "notes" fields is appended to its brief, under a heading.
- Task colors are dropped.

## [0.3.0-edge.2] - 2026-11-05

## [0.3.0-edge.1] - 2026-11-04

**One flight deck for the whole mission, a calmer chat, and a server that uses far less memory.**

### What's new

- **Flight deck.** A task's deck now shows the whole mission in one view: its phases, every task and its state, who is working on what, what is blocked and by what, and the proposals that wait for you. Done work stays visible. Toggle it with ⌘B. The right sidebar moves to ⌥⌘B.
- **A calmer chat.** Tool runs and notes fold into quiet one-line rows, with the time in the margin. Mail between agents shows as "Note to …" cards, and compaction summaries show as quiet notes.
- **A calmer workspace.** The sidebar lists only your tasks, grouped by repository, on web and phone. Markdown opens in a full-height reading view with an outline and reading progress.
- **Less memory, faster start.** The server no longer keeps a copy of all your data in memory. In our benchmark of a large workspace it used about 330 MB instead of about 1.2 GB, memory stopped growing with the data, and it started 8–52% faster.
- **More reliable updates.** Large update downloads no longer fail when a machine pauses, and no update step can wait forever.
- **And more.** Select text in a reply or a review finding to quote it in your next message, fullscreen fixes on Macs with a notch, Codex questions in the question card, and many smaller fixes.

### Upgrading from 0.2.0

- Podium backs up your database automatically before migrating. Rolling back means restoring `~/.podium/podium.db.backup-vupdate-*`.
- Every client reloads once on first connect. Nothing is lost.
- The text of each issue's "design" and "notes" fields is appended to its brief, under a heading.
- Task colors are dropped.

## [0.2.0] - 2026-10-12

**A much more reliable chat, a much faster Podium, and safer updates.**

### What's new

- **Stability.** The chat view in sessions is much more reliable. Messages now reach the agent in most sessions, and messages sent between agents have been improved too.
- **Speed.** The client and the server are both much faster, especially on large workspaces.
- **Cost per task.** See what each task costs, on the task header and the usage sheet.
- **Pi.** The Pi agent is now fully supported.
- **Mobile app.** The mobile app has been much improved.
- **Windows and Linux desktop.** Experimental builds are available.
- **Safer updates.** Updates show live progress, and a failed one rolls back instead of stranding machines.
- **And more.** Many smaller UX improvements and new features.

### Upgrading from 0.1.0

- Podium backs up your database automatically before migrating. Rolling back means restoring `~/.podium/podium.db.backup-vupdate-*`.
- Every client reloads once on first connect. Nothing is lost.
- **Sessions that are running during the upgrade keep running.** Until they end, they stay on the old terminal host and have some limits. A reopened terminal may not fully repaint until the agent next redraws, and delivery confirmation for messages to them may be less definite. Hibernating and resuming a session moves it to the new host, and so does starting a new one.

## [0.1.1-edge.4] - 2026-08-31

### Added

- Updates are now a first-class release pipeline rather than a one-shot script: every release
  attempt writes a build record, one release child owns each approved build, the publisher writes
  a ledger and reads it back, and a proposal has to be approved before it can be published.
- Headless bundles for all four platforms are cross-built from Linux, and CI proves the Darwin
  payloads actually run on real Macs.
- A `dev` update channel that resolves through the attached server's own feed, with trust held per
  channel, so a build can be tried without touching the stable or edge feeds.
- Settings shows every component version on one line when they agree and marks the ones that do
  not, so a partial update is visible instead of silent.
- The desktop shell serves its webview UI from the connected server, and refuses to run a baked-in
  UI older than the data already on the device.
- Links that point at Podium now share one address space, so an agent's offer links are clickable
  and open where they should — in the app for our own URLs, in a real browser for everything else.
- Quota windows record what each plan window came to before it reset, and are drawn as wide as
  they actually were.
- The flight deck gained a launch box in the task panel, a foldable left sidebar, drag-and-drop
  onto an empty deck, starting a task before choosing an agent, and the mission brief set as prose
  with a draggable cutoff.
- Mobile gained a native iOS round: glass tab bar, CLI terminal, embedded fonts, platform symbols
  and value pickers, and an offer to refresh when the server serves a newer phone build.

### Changed

- Every install converges to a single `podium.service`, so a machine cannot end up running two
  runtimes that disagree about which one is current.
- The brand accent is bisque, on both web and phone.
- Agent management no longer blocks an update from proceeding.

### Fixed

- The updater recovers from the states that used to strand it: legacy snapshots are found at boot
  and their child killed on close, snapshot records whose file is gone are dropped, recovery
  snapshots are verified off the event loop, stale deferred promises are all restated rather than
  only the newest, and trust survives a key rotation.
- Malformed, schemeless and deep-link URLs keep their authored detail instead of being rewritten
  on the way through the shell.
- Transcript streaming holds its refresh ownership across StrictMode remounts, publishes its
  stream health, and no longer flickers back to a stale pending state.
- Interrupted chat sends are cancelled and targeted correctly instead of landing after the fact.
- Mobile bounds its dictation audio buffering, transcript cache writes and artifact preview reads,
  and carries PTY frames across the webview seam as bytes.
- Releasing works again on both halves. The desktop manifest builder demanded a Windows bundle
  that is no longer built, which threw away the Linux and macOS shells that had built and signed
  correctly; Windows is now optional there. The headless half could not fetch its Zig toolchain
  after Zig changed its tarball naming, and its pinned action was too old to follow.

## [0.1.1-edge.2] - 2026-08-21

### Fixed

- Fresh VPS onboarding now installs from the same stable or edge channel as the app presenting the
  command, instead of forcing stable installs onto edge.
- The first-task repository picker now follows recent repository ordering and selects the correct
  machine checkout when a repository exists on multiple machines.

## [0.1.1-edge.1] - 2026-08-20

### Added

- Desktop: macOS Intel builds. The desktop app now ships a signed, notarized x86_64 DMG alongside
  the Apple Silicon one, and Intel macs get auto-updates via their own updater feed entry.

### Fixed

- Web: bundle CodeMirror's singletons exactly once, fixing editor breakage from duplicated state.

## [0.1.0] - 2026-08-20

### Added

**The first stable release.** Podium is mission control for coding agents: run Claude Code, Codex,
and other agent CLIs on your own machines, and drive them from a fast web UI — at your desk or from
your phone.

Everything from the `0.1.0-edge` series is folded in here. `stable` is now a channel you can
actually install from, not a promise.

- **Real terminals, remotely.** Every agent runs in a persistent PTY session on your machine — the
  real CLI in a real terminal, not a `-p` flag wrapper around it. Attach from any browser; nothing
  dies when you close the tab, lose your connection, or reboot.
- **Mobile first-class.** The web UI is a PWA built for running agents from a phone: check on a long
  task, answer an agent's question, kick off the next one.
- **Agents that track their own work.** A built-in issue tracker with CLI and MCP surfaces that
  agents drive themselves — they claim issues, file work they discover, and report progress while
  you watch the board.
- **Worktree-native.** Sessions group by git worktree, so parallel feature work across worktrees is
  the default workflow rather than something you fight for.
- **Multi-machine.** One server, many daemons: pair a VPS or a second workstation with a code, and
  start agents on whichever machine has the repo.
- **Self-hosted, single binary.** A compiled Bun binary for the headless server and daemon, plus an
  optional native desktop app. Your code and your agent credentials stay on your machines.
- **Signed self-updates.** Every release carries Ed25519 signatures, and every update — headless or
  desktop — is signature-checked before it is swapped in.

Podium is pre-1.0 and moves quickly: `edge` tracks `main`, and `stable` is this. Please file what
you find.

## [0.1.0-edge.20] - 2026-08-20

## [0.1.0-edge.19] - 2026-08-20

## [0.1.0-edge.18] - 2026-08-20

## [0.1.0-edge.17] - 2026-08-20

### Fixed

- One desktop update operation now converges every connected headless machine before the native
  shell replaces its own server, janitor, supervised daemon, operator web app, and Expo web app.
- Installed server-only coordinators can fetch and atomically install their exact signed target,
  preserve server-only versus all-in-one roles across restart, and refuse schema-unsafe rollback.
- Native installs are pinned to the operation version so a moving edge feed cannot install a
  different release, and source-host systemd deployments now manage and restart janitor explicitly.

## [0.1.0-edge.16] - 2026-08-19

### Fixed

- Detached headless updates now resolve the daemon self-restart and coordinator-restart race
  before either successor claims the daemon role. The self-restarted process waits before
  run-registry takeover and yields when the coordinator replacement is already live, so two
  `--takeover` contenders cannot terminate each other and leave the update pending.

## [0.1.0-edge.15] - 2026-08-19

### Fixed

- Settings reports the native desktop bundle's complete edge version, and detached headless
  updates now use signed-feed delivery and restart the janitor, daemon, and server into the
  downloaded release. The coordinator starts the daemon before its final server takeover so
  the update no longer remains stuck at `Restarting…` after replacing the installed binary.

## [0.1.0-edge.14] - 2026-08-19

### Fixed

- Settings now reports the native desktop bundle's complete edge version instead of only
  0.1.0, so a successful desktop update is no longer offered again.
- Detached headless installs now accept signed-feed updates and restart their server, janitor,
  and daemon into the downloaded release. The daemon successor waits for its predecessor to
  release its listeners instead of racing it and exiting during startup.

## [0.1.0-edge.13] - 2026-08-19

### Fixed

- Settings now reports the native desktop bundle's complete edge version instead of only
  0.1.0, so a successful desktop update is no longer offered again.
- Detached headless installs now accept signed-feed updates and restart their server, janitor,
  and daemon into the downloaded release instead of remaining on the old live version at
  Restarting.

## [0.1.0-edge.12] - 2026-08-19

### Fixed

- Detached headless installs now report signed-feed delivery capability when `PODIUM_HOME` is
  absent, so a desktop-triggered update can actually grant them the published release.

## [0.1.0-edge.11] - 2026-08-19

### Fixed

- Published headless binaries now identify themselves as installed even when detached persistence
  does not export `PODIUM_HOME`, so the new coordinator restart handoff is actually enabled.

## [0.1.0-edge.10] - 2026-08-19

### Fixed

- Detached and systemd headless installations now restart their daemon, server, and janitor into
  the downloaded release instead of leaving an updated binary on disk with the machine stuck at
  `Restarting…`.
- Settings now shows the native desktop bundle's full release version, including its edge suffix,
  so a successful desktop update no longer looks like the unchanged base version `0.1.0` or gets
  offered again.

## [0.1.0-edge.9] - 2026-08-19

### Fixed

- The native desktop can now host sessions on this device without its supervised daemon exiting
  immediately and being restarted in a loop.
- Fresh edge desktop installs now keep the bundled server, VPS onboarding commands, and joined
  machines on the edge update channel from first launch.

## [0.1.0-edge.8] - 2026-08-19

### Fixed

- Podium now detects Claude Code logins stored in the macOS Keychain and can transfer that
  native login to another owned Mac through the existing guarded credential-propagation flow.

## [0.1.0-edge.7] - 2026-08-19

## [0.1.0-edge.6] - 2026-08-18

## [0.1.0-edge.5] - 2026-08-18

## [0.1.0-edge.4] - 2026-08-18

### Fixed

- Setting up a new VPS could show an install command for the `stable` channel, which has
  no release published, so pasting it into the VPS downloaded nothing. The command now
  appears only once Podium knows which release train to install from, and says so when
  that is not the channel this Podium updates on.
- Updating from the downloaded disk image failed with a generic "could not install"
  message. Podium now recognises that it is running from its disk image and says so
  before downloading anything: move it to Applications and open it from there.
- The desktop app could try to install from the `stable` channel even when `edge` was
  selected, then report that nothing is published on stable. The channel is never
  guessed now — if it is not yet known, the install waits rather than substituting one.
- A new version could be offered a few minutes before its macOS build finished
  publishing, so the update dialog and Settings showed different version numbers and
  the install could not succeed. A version is now offered only once every file it
  names is actually downloadable.
- Reloading the page while an update was running briefly offered to start the update
  that was already in progress.
- Updating no longer surfaces a raw `JSON` error. The server restart an update
  performs is part of the expected process: interrupted reads are retried once the
  server answers again, and writes are never retried.
- The update dialog no longer offers an update the server would refuse, and a page
  running an older build is offered a reload instead.
- The yellow bar the server stamped into the page is gone — it covered the interface
  and pointed at a button that did not exist. The in-app banner covers the same
  ground, and a new message appears only if the app genuinely fails to start.
- The desktop app now remembers which channel its build came from, so an `edge`
  build no longer checks `stable`.
- Desktop update failures now say what actually went wrong — nothing published on
  this channel, unreachable network, or a genuine download failure — instead of
  reporting every one of them as a failed download.
- Settings shows the version of each component only when they differ.

## [0.1.0-edge.3] - 2026-08-18

### Fixed

- The native macOS app now discovers Codex, Claude, OpenCode, and other supported harnesses
  installed by Homebrew or configured by the user's login shell, even when the app is launched
  outside a terminal.

## [0.1.0-edge.2] - 2026-08-17

## [0.1.0-edge.1] - 2026-08-17

### Added

- Initial public prerelease.

### Fixed

- Desktop (local all-in-one): the app failed at launch with "Podium could not
  open its private replica — The string did not match the expected pattern."
  The replica boot gate fetched `/auth/status` relative to the page, which in
  the desktop webview is answered by the bundled UI instead of the server; it
  now asks the server directly, and a non-JSON answer fails closed with a
  clear message.
