# Moving a self-hosted workspace to Podium Cloud

This runbook moves one self-hosted Podium workspace to Podium Cloud. It is for the person who
runs the self-hosted server. You need:

- an administrator account on the self-hosted server;
- a Podium Cloud account with room for one more workspace;
- shell access to the server's computer.

The move copies the whole workspace: issues, sessions and their history, files, members,
automations, mail, artifacts and stored secrets. Machines keep their ids and their sessions
keep running. Afterwards the workspace is served by Podium Cloud, and the computer that was the
server becomes an ordinary machine of the hosted workspace.

How the move works inside is in [data-and-upgrades.md](../data-and-upgrades.md) under
"Moving the server to Podium Cloud". You do not need it to follow these steps.

## Times to expect

For a **58 GB workspace with about 102,000 parts**, the planning target is **about 40 minutes
frozen** on a link with an 85 ms round trip. This is an estimate. It assumes the upload
sustains about 48 MB/s (roughly 400 Mbit/s) and 85 parts per second for 20 minutes, with
another 20 minutes for preparing the package, importing it and switching servers. The source
sends up to 16 parts at once. Many small files, slower storage or more database rows can
extend the freeze. At 100 Mbit/s, the bytes alone take at least 77 minutes.

Check that the plan allows the stored files and that the hosted service accepts a package
this large. Its default package limit is 50 GiB. A 58 GB move needs a higher limit.

An earlier test on a local network measured a smaller workspace with the following contents.

- about 4,900 issues and 4,300 ended sessions;
- a delivery ledger of 700,000 messages;
- 2.0 GB of data, 714,603 rows.

| Phase (as the screen names it) | Time | What happens |
|---|---|---|
| Getting the import grant (account page) | a few seconds | |
| Checking the move | under 2 s | Podium Cloud, the grant and every online machine are checked. Nothing is frozen yet. |
| Pausing this server, Opening the import | 1 min 45 s | The server freezes the workspace, saves the rows and hashes the files. |
| Verifying the copy | 2 min | The source uploads 250 parts. |
| Switching servers | 12 min 50 s | Podium Cloud imports the package, then the old server hands over. |
| **From start to done** | **16 min 30 s** | |

The workspace is frozen from "Pausing this server" to the end: people can still open it, but
every change is refused until the move ends. Sessions keep running. The machines hold their
sessions' output and send it to Podium Cloud afterwards, so nothing is lost. Plan the move for
a quiet time. A smaller workspace is faster; the import time grows with the number of rows.

## Before the move

Work through this list on the self-hosted server.

1. **Versions.** Update the server and every machine to the current release. Podium Cloud
   refuses a move from a server whose schema level it does not know, or from a machine whose
   daemon is too old. The check names the server or the machine that is too old.
2. **Schema level.** Restart the server once after the update and wait until the screens are
   back. Every migration then runs before the move, not during it.
3. **Machines online.** Open Settings → Machines. Every machine you still use should be
   online. A machine that is offline during the move must be pointed at Podium Cloud by hand
   afterwards; see [A machine that was offline](#a-machine-that-was-offline).
4. **Free space.** The server saves database rows and a file manifest under `.server-transfer/`
   in its state directory. It reads transcripts, artifacts and other files directly from their
   original locations during upload. Budget roughly the size of `podium.db` and `podium.db-wal`
   (if present), plus the manifest, 10% and 64 MiB. "Checking the move" checks the available
   space before freezing the workspace. Leave the source files untouched until the move ends.
5. **Backups.** Take your own backup of the state directory and the key file before you
   start: stop the server, copy both, start the server again. The move does not need the
   backup and never reads it. It is your way back if anything outside the move goes wrong.
6. **Who you are on Podium Cloud.** Sign in to Podium Cloud with the e-mail address you want
   as the hosted workspace's owner. The other members of the workspace get an invitation by
   e-mail. Make sure their addresses in the self-hosted workspace are ones they can read.
7. **Tell the people.** Everyone can keep the old address open: when the move is done, an
   open Podium tab shows "This workspace moved to Podium Cloud" with a link to the new address.

## The move

1. **Get an import grant.** On the Podium Cloud account page, open your organization and find
   **Move a self-hosted workspace here**. Issue a grant and copy it. The grant is a secret, so
   treat it as a password: it lets anyone who has it move a workspace into your account. It
   is used once.
2. **Start the move.** On the self-hosted server, sign in as an administrator and open
   Settings → Machines → **Move server** → **Podium Cloud**. Copy the **Podium Cloud API
   address** shown beside the grant into the field with the same name, then paste the grant.
   The account page URL won’t work.
3. **Confirm.** Type `MOVE TO PODIUM CLOUD` and press **Move to Podium Cloud**.
4. **Watch the steps.** The screen shows the phases from the table above, each with its state.
   The move does not need the tab: you can close it and come back.
5. **When it is done**, the screen says the workspace is on Podium Cloud and links to it. A tab
   that was open on the old address shows "This workspace moved to Podium Cloud". The desktop
   app asks once whether to switch to the new address, then opens it.
6. **Sign in on Podium Cloud** with your account. The workspace is there, with you as its
   owner. The other members accept their invitation from the e-mail, create or sign in to
   their account, and find their own work as theirs.

### Check that it worked

- Settings → Machines on Podium Cloud lists every machine under the same name as before. All
  of them are online except any that were offline during the move.
- The machines take updates from Podium Cloud with no step on them. Each machine trusted your
  server's update key. During the move your server signed a handover from that key to Podium
  Cloud's, and Podium Cloud gives it to each machine when it connects. You do not need
  `podium update-key trust`. A machine that says "server update key changed outside pairing"
  trusted another key than your server's; trust Podium Cloud's key on it by hand.
- The running sessions are still running. Their output from before, during and after the move
  is in one history.
- Send a prompt to a session, send a mail, upload an artifact and search for an issue.

## Stopping a move

- **Before "Switching servers" has finished**, a move can still stop. Sign in to the Podium
  Cloud account page and press **Cancel the move** under **Moves**, then confirm. Podium Cloud
  drops everything it received. Within seconds the self-hosted server lifts the freeze and
  serves the workspace as before. Nothing in the workspace is lost. The self-hosted move screen
  has no cancel button.
- **A grant that was used is spent.** If the move had started sending, get a new grant from
  the account page before you try again. A move that stopped during "Checking the move" can use
  the same grant again.
- **A server that stopped during the move** (a crash, a power cut, a restart) does not serve
  the workspace when it starts again. It waits for the move's recovery: it asks Podium Cloud
  how far the import got, then either finishes the move or stops it and serves the workspace
  again. If the move screen is open, use **Check the new server**. After a restart the web
  address may answer "not found". Leave the original server running and run
  **`podium move-recover`** on that computer as the OS user that runs the server. Select the
  same Podium instance if you have several. The command checks the new server and acts on
  its answer. If the move finished, open Podium Cloud. If it stopped, reopen the original
  workspace after the server restarts. If the outcome is still uncertain, wait until Podium
  Cloud is reachable and run the command again. Do not restore a backup over the source.
- **Podium Cloud stopped during the import**: the import carries on by itself when Podium
  Cloud is back. The self-hosted server waits for it for up to 6 hours, frozen. A cancel on
  the account page ends the wait at once.

## After the move: there is no way back

When "Switching servers" finishes, Podium Cloud has accepted the workspace. From then on the
move cannot be undone from either side. The workspace lives on Podium Cloud, and changes made
there exist only there. Moving back to a self-hosted server is a new move in the other
direction, not an undo.

On the old computer, these stay:

- **The old database, frozen.** It holds the workspace as it was at the start of the move.
  Nothing writes to it again.
- **The workspace package** that was sent, under `.server-transfer/` in the state directory.
- **Your own backup** from before the move.
- **The daemon.** The computer is now a machine of the hosted workspace and runs sessions as
  any machine does.
- **The old address.** It answers every request with "This workspace moved to …". Browsers get
  a short page with a link, and apps and machines get the same answer as data.

These are gone from the old computer: server updates, the installation's own use of its
signing key and every self-hosted-only service. The key's handover to Podium Cloud's key, signed
during the move, stays valid on Podium Cloud for the workspace's machines.

## A machine that was offline

A machine that missed the move keeps dialing the old address. Its daemon does not switch
automatically when the old server replies that the workspace moved. Once the move succeeds,
repeat these steps for each offline machine.

1. In the moved workspace on Podium Cloud, open Settings → Machines → **Add machine** →
   **Create command**. Copy just the long token after `--join` in the generated command.
   Keep it private. It contains both the server address and the hosted workspace ID.
2. On the existing machine, run `podium set-server <token>`, then restart the daemon with
   `podium stop && podium`. A bare API address leaves the old workspace ID in place.
3. Check that the original machine appears online in Settings → Machines on Podium Cloud.
   It takes Podium Cloud's update key on that first connection, as the other machines did; it
   needs no `podium update-key trust`.
   If it stays offline, create a fresh command and use its token to join again with
   `podium join-config <token>`, then restart the daemon. If a second entry appears, verify
   which one is online before removing the old entry. Session history stays in the workspace.

## Removing the old installation

Wait until the move has been done for a while and the people are working on Podium Cloud.

- **To keep the computer as a machine**, leave Podium installed. To free the space, stop it
  (`podium stop`), move the frozen database (`podium.db` and its `-wal` and `-shm` files) and
  the `.server-transfer/` folder out of the state directory, and start it again (`podium`).
  Once Podium Cloud lists the machine as online, delete what you moved. The old address keeps
  answering "moved" until you remove the install.
- **To retire the computer completely**, remove the machine from Settings → Machines on
  Podium Cloud. Then stop Podium on the computer (`podium stop`), remove its service and
  delete its state directory and key file.
- Keep your own backup from before the move for as long as your own rules say. It is the only
  copy of the workspace as it was on the old server.
