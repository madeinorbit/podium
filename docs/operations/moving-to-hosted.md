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

## When the workspace is frozen

Allow time for a live copy first. In a 58 GB example, the server could copy 50,865 transcript
files (46.45 GB) before the freeze. The remaining work still included 13.23 GB of artifacts,
about 825,000 rows and the switch to Podium Cloud. In test moves of that example the live copy
took 26 to 28 minutes and the freeze 47 to 50 minutes: about 16 minutes to prepare and upload
the package (13.9 GB, 51,439 parts) and 31 to 34 minutes for the import and the switch. Plan for
a quiet period. The number of rows, storage speed and network speed all affect the length of
the freeze.

| Step on the move screen | Can people make changes? | What happens |
|---|---|---|
| Checking the move | Yes | Check the grant, versions, space and online machines. |
| Copying transcripts | Yes | Copy and read back session transcript files. At the end, pause only transcript mirroring to catch changes and verify the whole set. |
| Verifying the copy | Yes | Check that the grant is still valid. |
| Pausing this server | No | Freeze the source, prepare and upload the rows and all remaining files, then verify the package. |
| Switching servers | No, until the switch finishes | Import the workspace and hand over to Podium Cloud. |

During the freeze people can still view the source. Sessions keep running on their machines.
Output produced while mirroring is paused stays on the machines. When they connect to Podium
Cloud, mirroring continues from the last position copied with the workspace. If the move stops
before the switch, the original server resumes mirroring instead.

Check the plan and the hosted import limit against the **whole** workspace, including the
transcripts. The default limit is 50 GiB. A 58 GB move needs a higher limit.

## Before the move

Work through this list on the self-hosted server.

1. **Versions.** Update the server and every machine to the current release. Podium Cloud
   refuses a move from a server whose schema level it does not know, or from a machine whose
   daemon is too old. The check names the server or the machine that is too old.
2. **Schema level.** Restart the server once after the update and wait until the screens are
   back. Every migration then runs before the move, not during it.
3. **Machines online.** Open Settings → Machines. Every machine you still use should be
   online and updated **before the move starts**: machines that are online are switched during
   the move. A machine that is offline then follows on its own when it comes back, but only if
   it already runs this release or a later one; see
   [A machine that was offline](#a-machine-that-was-offline).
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
   is used once. Issue it close to the start. Allow enough time for both the live copy and the
   package upload before the grant expires (24 hours by default).
2. **Start the move.** On the self-hosted server, sign in as an administrator and open
   Settings → Machines → **Move server** → **Podium Cloud**. Copy the **Podium Cloud API
   address** shown beside the grant into the field with the same name, then paste the grant.
   The account page URL won’t work.
3. **Confirm.** Type `MOVE TO PODIUM CLOUD` and press **Move to Podium Cloud**.
4. **Watch the steps.** The screen shows the phases from the table above, each with its state.
   During **Copying transcripts**, watch the number of files checked and then the byte count.
   The count can restart as the server checks files changed during the live copy. Look for
   **Verified** with the file count and byte total. Expand it to see the SHA-256 digest that
   both servers agreed on. You can close the tab and come back.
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
- Open an older session and a running one. The transcript files come with the workspace, but
  a session's chat comes from its machine: until that machine connects to Podium Cloud and
  sends the older messages, the start of the chat says that they are still loading, or that
  the machine is offline. They appear there on their own as they arrive, and the line goes
  away. The chat of a session whose machine never connects again keeps saying so.
- Send a prompt to a session, send a mail, upload an artifact and search for an issue.

## Stopping a move

- **Before "Switching servers" has finished**, a move can still stop. Sign in to the Podium
  Cloud account page and press **Cancel the move** under **Moves**, then confirm. Podium Cloud
  drops everything it received. Within seconds the self-hosted server lifts the freeze and
  serves the workspace as before. Nothing in the workspace is lost. The self-hosted move screen
  has no cancel button.
- **A transcript copy that stops before the freeze** leaves the original workspace available.
  Restore the connection or restart the source. If the move stopped, retry with the same
  unexpired grant while it is still waiting. Podium Cloud rechecks files it already has and
  only needs missing or changed bytes or ranges sent again. No second freeze is needed for
  transcripts. Keep the original state directory intact. A transient failure keeps the waiting
  grant and its staged files for that retry. Canceling the move before the freeze, or canceling
  the grant, tells Podium Cloud to remove the staged files; expiry does the same.
- **Once the package upload begins**, the grant is bound to that package. If the move is
  aborted, or if you cancelled the grant or it expired, get a new grant before starting over.
- **A server that stopped after pausing the workspace** waits for recovery when it restarts.
  It asks Podium Cloud how far the import got, then finishes the move or serves the workspace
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

- **The old database, frozen.** It holds the workspace as it was at the freeze.
  Nothing writes to it again.
- **The workspace package** that was sent, under `.server-transfer/` in the state directory.
- **The original transcript files.** The package records their verified count, size and digest.
  It contains no copy of their bytes. Keep the originals until you have checked the hosted
  workspace. The same confirmation is in `.server-transfer/journal.json` under
  `record.hosted.transcripts`.
- **Your own backup** from before the move.
- **The daemon.** The computer is now a machine of the hosted workspace and runs sessions as
  any machine does. It takes Podium Cloud's updates, often within a minute of the move. If it ran
  no agents while it was the server, it runs none from its next start on; turn agents on for it in
  Settings → Machines.
- **The old address.** It answers every request with "This workspace moved to …". Browsers get
  a short page with a link, and apps and machines get the same answer as data. The answer
  carries a statement of the move that your server signed before the switch. A machine that was
  offline needs it to find Podium Cloud, so **leave this computer on, with Podium installed and
  running at the same address, until every machine has followed**.

These are gone from the old computer: server updates, the installation's own use of its
signing key and every self-hosted-only service. The key's handover to Podium Cloud's key, signed
during the move, stays valid on Podium Cloud for the workspace's machines.

## A machine that was offline

**The machine must have been running this release or a later one before the move.** An older
release cannot follow: it keeps trying the old address, and the old server can no longer send it
an update. Such a machine needs the steps [by hand](#by-hand). So does every machine still offline
from a move that was made before this release, because that old server signed nothing.

Otherwise you do nothing. When the machine comes back it asks the old address, and gets the
statement of the move that your server signed. It then:

1. checks the statement with the update key it took from your server when it joined;
2. connects to Podium Cloud with its own credential, to see that it is accepted there;
3. saves the new address and the workspace, and stays connected to Podium Cloud.

This takes a few seconds. What its sessions reported while it was offline arrives in the hosted
workspace. Check that the machine appears online in Settings → Machines on Podium Cloud.

A machine that cannot do all of this changes nothing: it keeps the old address, tries again
(at most a minute apart) and writes one line to its log for each reason, "the old address says the
server moved; staying on the old address". The reasons are:

| Reason in the log | What to do |
|---|---|
| The old address gave no signed statement | The old server ran a release that did not sign moves yet, or it had no update key. Follow the steps by hand. |
| The machine has no update key, or the statement is signed by another key | The machine joined before servers handed out their key, or the server changed its key while the machine was offline. Follow the steps by hand. |
| The statement and the answer differ, or the address does not use https | Something other than your old server may be answering at that address. Check it before you go on. |
| The new server did not accept this machine | The line ends with Podium Cloud's answer. It may be a network problem that passes. A machine removed from the workspace has to join again. |
| This machine's Podium is too old for the new server | It takes the update that Podium Cloud sends and follows after it. A failed update is tried again after an hour, and the machine keeps the old address until then. If the line says that no update was sent, update Podium on the machine by hand. |

### By hand

Use these steps when a machine does not follow, or when the old computer is gone.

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

Wait until the move has been done for a while and the people are working on Podium Cloud. Wait
also until every machine is online in Settings → Machines there: a machine that is still offline
finds Podium Cloud only through the old address. After you remove the installation, or change this
computer's address, such a machine needs the steps [by hand](#by-hand).

- **To keep the computer as a machine**, leave Podium installed. To free the space, stop it
  (`podium stop`), move the frozen database (`podium.db` and its `-wal` and `-shm` files) and
  the `.server-transfer/` folder out of the state directory, and start it again (`podium`).
  Once Podium Cloud lists the machine as online, delete what you moved. The old address keeps
  answering "moved" until you remove the install.
- **To use the computer with another server of your own**, create a join command on that server and
  run `podium setup --join <token>` here with its token. The computer gives up its credential for
  Podium Cloud and joins as a new machine. Its entry in Settings → Machines on Podium Cloud stays
  offline until you remove it. Do this only when every machine is online on Podium Cloud: from
  then on the old address no longer leads a machine there.
- **To retire the computer completely**, remove the machine from Settings → Machines on
  Podium Cloud. Then stop Podium on the computer (`podium stop`), remove its service and
  delete its state directory and key file.
- Keep your own backup from before the move for as long as your own rules say. It is the only
  copy of the workspace as it was on the old server.
