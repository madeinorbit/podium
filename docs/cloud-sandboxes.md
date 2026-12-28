# Cloud sandboxes

Choose **Cloud** in the machine picker when starting a task, or pass
`--machine cloud` to `podium issue start`. Podium gives the task a sandbox with
its own disk. You can follow the start on the task, send a message while the
code downloads, and open a terminal from the Cloud menu.

Agents on a task normally share its sandbox and worktree. A sandbox belongs
to one member. **Every agent and program in it can read credentials available
there.** Only run code you trust with those credentials. Use the smallest
permissions that let the task do its work.

## Sign in and get the code

Choose a credential for the agent, or set a default in **Settings → Credentials**.
Podium can supply a vault credential, use a login already in your sandbox, or
bring a compatible login from one of your connected machines. Choosing Cloud
allows that last step. A copied access token can expire. Keep the source
machine connected for renewal, or use a vault credential for longer tasks.
If the task asks you to sign in, follow the link on the task. An agent that
needs a login waits for it.

The repository needs a remote. Push any local files the sandbox will need,
including the setup scripts below. Podium uses HTTPS for sandbox clones,
including remotes written as SSH addresses. Public repositories need no
login. For private repositories, connect the workspace GitHub App, add a git
token for the host, or allow **Use the git logins of my machines in my
sandboxes** in Credentials. The git helper asks for a credential when git
needs one. Keep tokens out of remote URLs and scripts.

## Prepare a project

Commit these optional files at the root of the repository. Podium runs them
**only in Cloud sandboxes, never on your own machines**. They run as the agent
user from the cloned repository root. Use an executable script with a
shebang, or a plain shell script that works with `/bin/sh`.

| File | When it runs | Time limit |
| --- | --- | --- |
| `.podium/setup` | Once per project in a sandbox, after the clone and before the first agent starts | 20 minutes |
| `.podium/resume` | After each wake, before sessions restart | 10 seconds |

For example, a project that uses Bun can install its dependencies in
`.podium/setup`.

```sh
#!/bin/sh
set -eu
bun install --frozen-lockfile
```

Keep resume short. Use it to restore temporary state, such as a directory in
`/tmp`. Changes to the disk survive sleep. An exported shell variable lasts
only for that script and its children. Use the project settings below for
values that other processes need.

During setup the task says **Setting up**. A failed or timed-out setup
still lets the agent start. Its first prompt includes the log location.
Open **Setup failed → View log** on the task to see what happened. **Sandbox
log** shows successful output and the most recent resume. The task shows
the end of the output and the log path in the sandbox. To check a fix,
run the script manually in the sandbox terminal or start a fresh sandbox.

## Give the project environment variables

1. Open **Settings → Projects**, choose the project and find **Sandbox environment**.
2. Select **Add value**. Enter a variable name, such as `PACKAGE_TOKEN`.
3. Choose **Personal** for your own sandboxes. Admins can choose **Workspace**
   to make a value available to every member’s sandboxes for this project.
4. Enter the value and choose **Save value**. Podium stores it in the vault.
   You can see the name, replace the value or remove it. You cannot reveal
   the saved value in settings.

A personal value wins when both scopes use the same name. Scripts, agents and
terminals receive current values when they start. Restart an existing process
to pick up changes. Each scope holds up to 64 names and 64 KiB of data. Names
use letters, digits and underscores and cannot begin with a digit. Podium
reserves some names, including `HOME`, `PATH` and names starting with `PODIUM_`.

Keep values out of output. Podium masks literal values in script logs, but
a program can still print transformed data, save a value in a file or send it
elsewhere. Avoid shell tracing and commands that print the environment.

## Sleep, saving and limits

A sandbox normally sleeps after ten minutes without work or viewers. A
message, a terminal or a command wakes it. Reading the chat leaves it
asleep. You can also choose **Put to sleep** or **Wake** from the Cloud menu.

Your workspace plan determines available sizes and how many sandboxes can
be awake. When all places are in use, put an idle sandbox to sleep to free a
place. The default size is Medium, with four CPUs and 8 GB of memory.

Commit and push work you want to share. Podium saves unpushed commits and
uncommitted work by branch before sleep or deletion. A save is separate
from a push to your remote. Keep important files in the repository. Installed
tools, ignored files and local logs can disappear when the sandbox is deleted.
Once its last task and agent finish, a sandbox can be deleted after three
days. A sandbox left asleep for 14 days can also be deleted. Sending a new
message after deletion restores saved work and the conversation in a fresh
sandbox.
