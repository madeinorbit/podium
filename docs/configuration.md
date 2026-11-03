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
installer flows own the file. Settings → Network is read-only.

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

**It also switches on the assistant MCP.** Outside assistants (ChatGPT, Claude,
Grok, any MCP client) connect to `<publicUrl>/assistant/mcp` with an OAuth
access token, and that URL is the token's required audience, so the endpoint
and its RFC 9728 metadata (`/.well-known/oauth-protected-resource/assistant/mcp`)
answer 404 until a public URL is set. Changing the URL invalidates every
assistant's token. The route is `apps/server/src/modules/assistant-mcp/`.

**The access-token contract** (`token.ts`), for this server's own issuer and for
any issuer a composition adds (Podium Cloud). The token is a JWT with header
`typ: at+jwt`, signed ES256 or EdDSA by a key in the issuer's JWKS. It carries
`iss` (a trusted issuer), `aud` (the `/assistant/mcp` URL), `sub`, `client_id`,
scope `podium.tasks`, `exp` and `iat` (at most an hour old; 30 s clock skew is
tolerated), and optionally `client_name` and `jti`. Cloud adds `podium_ws`, the
workspace id.

`podium_connection` binds a token to the Podium connection its consent made
(the connection id, a string). A bound token is served only through that
connection, and only while it exists, belongs to the token's member and client,
and is not revoked; it never creates a connection. This server's own issuer
binds every access token, at code exchange and at refresh, to the active
connection that Allow created. A token without the claim may create the
connection on first use, but only while the member has never revoked a
connection for that client. Without a binding, a token minted before the revoke
cannot be told apart from one minted after it, and `iat` is not accepted as
proof, because a clock that runs ahead makes an old token look new. So an issuer
that does not bind its tokens cannot reconnect a client after a revoke. Such an
issuer must emit `podium_connection`.

An assistant's tasks are sub-issues of its connection's home issue. The tools
are `list_repos`, `start_task`, `list_tasks`, `get_task` and `stop_task`
(`task-tools.ts`). They report Podium's own task word and stage from the deck,
and they reach only the home issue's subtree. A `start_task` with a `requestId`
reuses the issue-create idempotency, so a retry returns the same task for as long
as the applied-mutation receipt is kept (30 days, pruned at boot). Without a
`requestId`, the same instructions from the same connection within 15 minutes
return the open task already filed. `stop_task` closes the task as cancelled
through the ordinary close, so the branch is always kept.

`reply` (`reply-tool.ts`) steers a task the way its person would in Podium. A
choice on an offer sends that action's prompt as the person's turn, which clears
the offer. A choice on a pending question answers it through the same path as the
web. Free text goes to the task's issue as the person's message, ending with
"(via <assistant>)", and wakes or starts a session when none is running. These
sends run as the connection's member, after the connection has reached the task
(`steering.ts`). While a task is in `review`, choices are refused with a link to
Podium, so landing stays with the person; free text still goes through. A
`requestId` becomes the message's own id, so a retry is not sent twice.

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

`on` (default) or `off` — whether this server mirrors and indexes daemon
transcripts into `<stateDir>/transcripts`.

This one is a **user-facing choice first**: Settings → Privacy carries "Mirror
transcripts to this server", stored as an instance-tier settings row, and the
env and config layers sit *above* it. An untouched toggle is not "off" — it is
nobody having chosen, and the built-in answer is on. When a deployment sets
either layer, the toggle renders locked **at the value the deployment chose**,
naming the layer: a disabled control that is also wrong would be worse than no
control at all.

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
