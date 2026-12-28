# Hosted Podium: threat model

Status: draft for the pre-launch security review (POD-8466), 2026-12-13.
Read at Podium `integrate/6951-cloud-hosting` 1e6920acba and podium-cloud `main` fd07ad9
(whose `oss/podium` pin is the same Podium commit). Paths starting `cloud:` are in the
podium-cloud repository; every other path is in this repository.

This document describes the hosted service: many workspaces share each server process and
one database. A self-hosted install has one workspace and one operator; where its controls
differ, the difference is noted, not modelled.

It has four parts: the assets an attacker wants, the actors who might attack, the trust
boundaries between them, and the controls at each boundary with the file that implements
each control. A control without a file is a claim, not a control; the review files a finding
for every control it cannot find in code.

## 1. Shape of the hosted service

```
 browser / desktop / phone          customer machine (daemon)
        │  HTTPS, WSS                    │  WSS (daemon link), HTTPS (files)
        ▼                                ▼
 ┌─────────────────────────────────────────────────────┐
 │ Caddy front (public; generated from FRONT_CONTRACT) │  cloud: apps/hosted-server/front/caddy.ts, infra/<deployment>
 └──┬──────────────┬───────────────┬───────────────────┘
    │ anything else│ /feed         │ /live/<slot> (slot's machine)
    ▼              ▼               ▼
 ┌──────┐     ┌──────┐        ┌─────────┐   internal pipe  ┌────────┐
 │ api  │     │ sync │        │ machine │◀────────────────▶│ worker │
 │ pool │     │ pool │        │  pool   │◀──── api ───────▶│  pool  │
 └──┬───┘     └──┬───┘        └────┬────┘                  └───┬────┘
    └────────────┴──── Postgres (pools DB) ────────────────────┘
    platform DB (identity, billing)      object storage (file bucket)
 static web app and account pages: a Cloudflare worker (cloud: apps/app)
```

- **Front** (`cloud: apps/hosted-server/front/caddy.ts`, `cloud: infra/<deployment>`): Caddy,
  generated once per process set from `FRONT_CONTRACT`, and the only public listener of the
  pools. It knows process names and ports and nothing about workspaces: `/live/<slot>/*` goes to
  that slot's machine process with the prefix stripped, `/feed` to Sync, and every other path
  (including `/live/where`) to an api process round robin.
- **Pools** (`cloud: infra/pools.ts`, `cloud: infra/<deployment>/compose.yaml`,
  `cloud: apps/hosted-server/src/pool.ts`): four roles, one role per process. `api` serves every
  HTTP path that is not live; `machine` holds daemon links, client request sockets and terminals
  of the workspaces it owns; `sync` serves `/feed` read only; `worker` runs background jobs and
  takes no public traffic. No pool has a public service; they listen on the private network
  only.
- **Edge**: the code inside every serving process that binds one request or socket to one
  workspace before any workspace code runs (`apps/server/src/workspace-edge.ts`).
- **Internal pipe**: the machine pool's private listener through which api and worker
  processes reach the process that holds a workspace's daemon links
  (`apps/server/src/modules/machine-queries/pipe.ts`).
- **Platform**: sign-up, sign-in, accounts, organisations, invitations and billing state, on
  its own database (`cloud: packages/platform`, built on `packages/identity`).
- **Daemon**: the Podium daemon on a customer's machine. It runs agents, holds source code,
  and talks to its workspace's machine process over one link.

## 2. Assets

| Asset | Where it lives | Why it matters |
|---|---|---|
| Customer source code and transcripts in transit | Daemon; daemon link; machine process memory; transcript and file rows; file bucket | The product's core content. A leak across workspaces ends the business. |
| Provider credentials (model API keys, subscription tokens, Git tokens) | Vault-sealed rows; delivered to a daemon over its link | Directly spendable and reusable outside Podium. |
| Sign-in sessions | Hashed session rows in the platform DB; host-only cookie; bearer tokens on desktop, phone and CLI | Whoever holds one acts as the person. |
| Workspace data (issues, settings, members, artifacts) | Pools DB rows keyed by workspace; file bucket objects | Confidentiality and integrity per workspace. |
| The vault outside key | A key file each pool process reads at boot (`PODIUM_CLOUD_VAULT_KEY`), the Sync pool included; also in the deploy pipeline's and Fly's secrets; no rotation (POD-8743) | Unwraps every workspace's data key; with a database copy it opens every sealed secret. |
| Process secrets (internal pipe secret, operator token, platform signing secret, bucket keys) | Fly secrets per pool | Each lets its holder cross one boundary. |
| Availability of a shared process | Every pool process | One workspace must not be able to stop or starve the others it shares a process with. |

## 3. Actors

| Actor | Starts with | Wants |
|---|---|---|
| Anonymous internet | Network access to the front, the app worker and the platform pages | An account it did not earn, any workspace data, denial of service |
| Signed-in stranger | A verified account, no membership of the target workspace | Membership, data or a foothold in someone else's workspace |
| Member of another workspace | A full workspace of its own on the same processes, its own daemons | Reads or writes in a neighbour workspace through shared processes, caches, jobs, files |
| Member of the same workspace with less access | A member (non-admin) role | Admin actions, other members' credentials, other members' sessions and machines |
| Hostile daemon | A machine enrolled in a workspace and full control of what it sends; on hosted anyone who signs up can enroll one | Rows of other machines or workspaces, other members' sessions in the same workspace, the shared process's memory or CPU, code execution in clients |
| Compromised client app | A modified web, desktop or phone client with a member's session | Anything the session's capabilities do not allow; other members' devices |
| Operator with database access | Read and write on the pools and platform databases, no process secrets. With write alone, membership rows suffice to impersonate and audit rows can be deleted (POD-8748); a sealed row can be overridden with plaintext (POD-8745) or moved between workspaces (POD-8746) | Plaintext secrets, impersonation without trace |
| Deploying operator | Every process secret (`cloud: infra/SECRETS.md`) as well as database access | Everything; modelled apart from the database-only operator |
| Support person | Whatever the support-access grant gives (POD-8549, not landed at this read) | Customer data beyond the grant, or after it ends |

## 4. Trust boundaries

| Boundary | Between | Crossed by |
|---|---|---|
| B1 Front (Caddy) | Internet and the private pools | Every HTTP request and socket |
| B2 Edge | A request and one workspace's composition | Every request inside a serving process |
| B3 Api | A signed-in principal and the workspace's rows | Every tRPC call and plain HTTP route |
| B4 Sync | The change log and a device | `/feed` sockets |
| B5 Machine | Client request sockets and live session state | Client sockets, terminals |
| B6 Worker | Job rows and the work they cause | Every job run |
| B7 Pipe | Api and worker processes and the machine process | Machine queries and commands between processes |
| B8 Daemon link | A customer machine and the shared machine process | Reports, query answers, terminal output, enrollment |
| B9 Object storage | Processes and the file bucket; browsers and signed file URLs | Uploads, downloads, `/files` |
| B10 Platform | Account pages and identity APIs and the platform DB | Sign-up, sign-in, invitations, account changes, webhooks |

## 5. Controls per boundary

Each row names one control and the file (and line, at the commits in the header) that
implements it. `server/` is `apps/server/src/`; `identity/` is `packages/identity/src/`;
`cloud:` paths are in podium-cloud. A reviewer marks each row holds, partial or absent.

### B1 Front (public entry)

| Control | File |
|---|---|
| Pools have no public service; Caddy is the only public listener; the pipe port is in no service. The private network also holds the smoke daemon, and the platform reads `x-forwarded-for` from any peer on it (POD-8698) | `cloud: infra/pools.ts`, `cloud: infra/<deployment>/compose.yaml`, `cloud: apps/hosted-server/front/caddy.ts` |
| The front is generated from `FRONT_CONTRACT` and the deployment's process set: refused paths answer 404 in any spelling and under every live base; `/live/<slot>/*` reaches that slot's machine process with the prefix stripped and no retry elsewhere; `/feed` reaches Sync; `/live/where` and every other path reach an api process round robin, checked on `/ready` | `cloud: apps/hosted-server/front/caddy.ts`, `cloud: infra/<deployment>/processes.json`, `cloud: infra/<deployment>/caddy/Caddyfile`, `server/live-directory/front-contract.ts` |
| Every process applies the front guard itself: when the peer is one of the front's addresses in `PODIUM_ROUTER_ADDRESSES` (now the front's addresses), it refuses `/operator*`, `/platform/operator*` and `/metrics` in any spelling (decoded and folded) before any route, not relying on how the front decodes a path | `server/live-directory/front-guard.ts`, `server/server.ts:3011-3016`, `server/sync-process.ts:961-962`, `cloud: apps/hosted-server/front/caddy.ts` |
| The front knows process names and slots, not workspaces: `GET /live/where` answers the holder slot's base and a 60 s connect token bound to workspace, slot, principal and use; a machine process checks the token before anything else, and a client whose dial fails resolves again with `avoid` | `server/live-directory/route.ts`, `server/live-directory/directory.ts`, `server/live-directory/connect-token.ts`, `server/live-directory/slots.ts` |
| `x-forwarded-for` is overwritten with the caller's address (the trusted proxy hop in front read right to left), never appended; `X-Forwarded-Proto` set to https; `X-Real-IP`, `Forwarded` and `Via` dropped; the caller's `Host` kept | `cloud: apps/hosted-server/front/caddy.ts` |
| Caller address keys failed admissions and selector lookups from the last `x-forwarded-for` entry only when the socket peer is a front address in `PODIUM_ROUTER_ADDRESSES`; otherwise the socket peer | `server/admission-refusals.ts` |
| Body size per path from `FRONT_CONTRACT.body` (longest prefix first), refused past it before the process; WebSocket frames pass with no front limit or close-code filter, and the server's own limits apply | `cloud: apps/hosted-server/front/caddy.ts`, `server/live-directory/front-contract.ts`, `server/edge-limits.ts`, `server/gateway/socket-limits.ts` |
| HSTS, `nosniff` and `Referrer-Policy` added on every answer; a process's own value wins; no access log, so a live dial's connect-token query is not logged | `cloud: apps/hosted-server/front/caddy.ts`, `cloud: infra/<deployment>/README.md` |
| A config reload keeps open sockets for 12 h (`stream_close_delay`); a container restart closes them and client apps and daemons resolve again through `/live/where` | `cloud: apps/hosted-server/front/caddy.ts`, `cloud: infra/<deployment>/README.md` |
| The static app and account pages proxy nothing; backend prefixes answer 404 | `cloud: apps/app/src/worker.ts:48-64,193-201` |
| App shell CSP: hashed scripts, `object-src 'none'`, `base-uri 'none'`, `form-action 'self'`, frame-ancestors self and tauri. `frame-src` admits the API origin, a deliberate trust of every `/files` response (the route UI-1 used, POD-8674) | `cloud: apps/app/scripts/csp.ts:136-176`, `cloud: apps/app/src/worker.ts:143-175` |

### B2 Edge (request to one workspace)

| Control | File |
|---|---|
| Entry-point table: every path is member, signed-in, credential or unbound | `server/workspace-edge.ts:97-314` |
| Hosted: a path without a row is bound and member only (fails closed) | `server/workspace-edge.ts:320-364` |
| Plugin rows after core rows; cannot shadow one | `server/workspace-edge.ts:384-414` |
| Hosted takes a workspace by id: a hosted `api` process resolves a slug in `Podium-Workspace` or `?workspace=` through the hosted edition; `machine` and Sync take the id only; none 400, two different 400 | `server/workspace-edge.ts`, `server/server.ts:1280-1295`, `server/plugins.ts` |
| Binding and composition kept per Request object; an unbound request throws | `server/workspace-edge.ts:636-672` |
| Failed-admission block before any load | `server/workspace-edge.ts:692-700,765-767` |
| Principal must act in the bound workspace | `server/workspace-edge.ts:1072-1085`; tRPC context again at `server/server.ts:2215-2224`, `server/trpc.ts:223-229` |
| Unknown workspace 404; loading or capacity 503; suspended or deleted: members 403/410, others the unknown answer. A signed-in non-member cannot tell unknown from inaccessible; an anonymous caller can (POD-8708) | `server/workspace-edge.ts:706-727,823-840` |
| Each composition has its own store, files, identity seam and member resolver | `server/workspace-composition.ts:139-196` |
| Hosted refuses a workspace whose vault key cannot be used | `server/workspace-composition.ts:143-150` |
| Client-sent `x-podium-peer-address` deleted; peer from the native server | `server/server.ts:1043-1057` |
| Relay-fact headers stripped; trusted only on a private listener with a secret | `server/server.ts:2654`, `server/gateway/relay-facts.ts:52-66,91-95` |
| Edge middleware before every route | `server/server.ts:1636` |
| Unbound process routes: `/readiness`, `/version`, `/cloud/healthz` read the database per anonymous request; `/readiness` depends on other workspaces (POD-8703, POD-8707) | `server/server.ts:1717-1766` |
| Store statements scoped by workspace; cross-workspace statements allowlisted. The runtime pins the bound value; only a test checks the SQL, and it skips files outside `store/` (POD-8712) | `server/store/cross-workspace-allowlist.ts` |
| Capacity limit and load gate, on the live host only; the data host every api request loads has neither (POD-8702) | `server/workspace-host.ts:388-408` |
| Suspension drains a held workspace; writes to a suspended workspace 403 | `server/workspace-suspension.ts:68-91`, `server/workspace-suspended-answer.ts:100-104` |

### B3 Api (principal to rows)

| Control | File |
|---|---|
| `clientAuthGuard`: active member, member fence, daily renewal; on `/sync`, `/files`, `/trpc`, `/desktop-stream` | `server/auth-route.ts:34-65`; mounts `server/server.ts:1881-1883,1943,2093,2188-2194` |
| Resolve: HMAC-verified token, hashed lookup, unexpired, email verified, membership active, member row enabled; bearer refused over plain HTTP | `identity/membership/workspace.ts:64-125`, `server/identity/member-of-request.ts:223-257` |
| Held connections revalidated (session alive, role and membership unchanged) | `identity/membership/workspace.ts:150-166` |
| Capability principal walks `spawnedBy` to the owner; membership read live | `server/capability-principal.ts:38-63,178-204` |
| Front door order: workspace, no system principal, exposure, role floor, `authorize`. Derived-family queries bypass it and receive no principal (POD-8700, POD-8706, POD-8711) | `server/modules/front-door.ts:74-89`, `server/modules/derived-family.ts:483` |
| Issue authz: role gate, then scope gate; private-entity reach | `server/issue-authz.ts:53-145` |
| Member routes: admin check and password re-confirmation, skipped for an admin without a password (POD-8709) | `server/member-routes.ts:164-182,231-304` |
| Admin routes and sign-in routes: admin role | `server/admin-routes.ts:261-316`, `server/sign-in-routes.ts:99,122` |
| Origin refusal on auth, member, admin, sign-in and phone-pairing routes. `/trpc` has no Origin or CSRF check and accepts multipart and GET queries with side effects (POD-8713) | `server/origin-refusal.ts`, `server/auth-route.ts:153-160`, `server/member-routes.ts:149-155`, `server/admin-routes.ts:233-239` |
| Credentialed CORS only for allowed origins, plus every loopback and `tauri:` origin unconditionally (POD-8692) | `server/http-cors.ts:82-145` |
| Census of every entry point and its verdict | `server/api-surface.ts`, `server/api-surface.census.test.ts` |
| Body limits: 1 MiB default, 11 MiB uploads, 8 MiB `/sync`. No per-workspace HTTP admission on the api pool; a tRPC batch has no size limit (POD-8704) | `server/edge-limits.ts:211-224,268-282` |
| Zod bounds census | `server/input-limits.census.test.ts` |
| Plan limits (members, machines, stored bytes) | `server/plan-limits.ts`, `server/workspace-lifecycle.ts:524-538` |
| SSRF guard for workspace-chosen URLs | `server/workspace-fetch.ts:49-77` |
| Shell headers: CSP, frame-ancestors, HSTS, nosniff | `server/shell-headers.ts:362-412` |
| An api process holds no session objects, terminals or links: role parse refuses api with machine; live host only with machine; socket paths refused | `packages/runtime/src/config.ts:2688-2701`, `server/server.ts:1255,2420-2436,2471`, `cloud: apps/hosted-server/src/pool.ts:67-89`, proof in `server/api-process-proof.core-process.bun.test.ts` |
| Operator routes need a bearer token, constant-time compare | `server/operator-routes.ts:147-164` |

### B4 Sync (`/feed`)

| Control | File |
|---|---|
| Read-only database role on the pools database only; the Sync pool also gets the platform app (write) role, the vault outside key and the operator token (POD-8742) | `cloud: infra/pools.ts` (`POOL_SECRETS`, read role for `sync`) |
| Serves `/feed`, `/health`, `/ready`, `/version`; everything else 404 | `server/sync-process.ts:1-42` |
| Admission as `/client`: origin, edge binding, member | `server/sync-process.ts:794-829` |
| Member removal follows; heartbeat re-checks sign-in | `server/sync-process.ts:39-42` |
| WebSocket origin check | `server/gateway/client-upgrade.ts:122-140,212-222` |

### B5 Machine (client sockets, live state)

| Control | File |
|---|---|
| Client frame limit 1 MiB; per-workspace socket counts; frame and terminal-byte buckets | `server/gateway/socket-limits.ts:10`, `server/workspace-limits.ts:306-347`, `server/workspace-rates.ts:49-56` |
| WebSocket origin check | `server/live/gateway/ws-server.ts:990-998` |
| Machine query asked by a member: per-kind `askedBy` and machine `use` | `server/modules/machine-queries/service.ts:455-530` |
| `/files/asset`: caller holds `use` on the machine; root must be a registered repo; `..` collapsed; 10 MB | `server/file-asset-route.ts:47-49,84-103,146` |
| Desktop stream: sandbox CSP, view token | `server/modules/desktop/stream-transport.ts:240-296` |

### B6 Worker (jobs)

| Control | File |
|---|---|
| No request listener (the metrics listener runs here too, aggregates without workspace or person labels, `server/metrics.ts:15-23,118-138`); reaches machines only through the pipe | `server/background-worker.ts:6-41,253` |
| A job's workspace is the row's `workspace_id`, never the payload; the store is opened for it. Every handler also receives the whole-database handle (`runner.ts:859`), so the control is per-handler discipline; the handlers using it (purge, purge-blobs, usage.measure, file jobs, presence reads) key by the job's workspace; purge-blobs does not check the purge happened (POD-8749) | `server/modules/jobs/runner.ts:816-828` |
| Machine-link lane refuses a live composition of another workspace | `server/modules/jobs/runner.ts:788-807` |
| Payload checked against its kind's schema | `server/modules/jobs/runner.ts:809-815` |
| Core job kinds load before plugin kinds; a plugin cannot shadow one | `server/server.ts` (`loadPluginJobKinds`, in `bootServer`) |
| Purge of blobs only for its own workspace key | `server/modules/workspace-purge/purge-job.ts:228-235` |

### B7 Pipe (between processes)

| Control | File |
|---|---|
| Separate listener, not in any Fly service | `cloud: infra/pools.ts:58-59,83-84` |
| Shared secret of at least 32 characters, previous one for rotation, constant-time compare; 401 otherwise | `server/modules/machine-queries/pipe.ts:220-235,285-287,601-648`, `cloud: infra/pools.ts:458-508` |
| Header workspace must equal body workspace | `server/modules/machine-queries/pipe.ts:299-308` |
| Holder dispatches only into its own live composition, else `{held:false}`; service checks again. The holder skips the access check and trusts the asker's `member` claim, so the one pipe secret reaches every customer machine (POD-8747) | `server/server.ts:1426-1431`, `server/modules/machine-queries/service.ts:467-473` |
| Body limits: answer limit plus 64 KiB; `/holds` 4 KiB; unknown fields stripped | `server/modules/machine-queries/pipe.ts:83-107,292-293,433,459` |
| In flight: 64 total, 8 per workspace | `server/modules/machine-queries/pipe.ts:237-269` |
| Secret-bearing kinds only over a private pipe (unix, https, loopback or declared encrypted) | `server/modules/machine-queries/pipe.ts:49-51,561-568`, `server/modules/machine-queries/service.ts:880`, `cloud: infra/pools.ts:251-255` |

### B8 Daemon link

Section 7 lists every input and its check.

### B9 Object storage and `/files`

| Control | File |
|---|---|
| One bucket, `<workspaceId>/` prefix; a store handle cannot name another workspace | `packages/blob-store/src/s3.ts:4-6,186-189,505-548` |
| Key segments `.` and `..` refused | `packages/blob-store/src/key.ts:60` |
| Artifact ids `^(?!\.)[A-Za-z0-9._-]+$`; content type from a fixed table, else octet-stream | `server/modules/issues/artifact-store.ts:66-108,211-259` |
| `/files/artifact`: store is the bound workspace's; path segment must equal it | `server/file-artifact-route.ts:54-59,98-102`, `server/server.ts:2145-2157` |
| Raw file headers: nosniff; sandbox CSP without `allow-same-origin` on every type outside a closed inert list (raster images, PDF, audio, video, plain text, octet-stream), whatever `Sec-Fetch-Dest` says; attachment for `?download=1`. At the review base the sandbox applied only to HTML or a top-level load, and a framed SVG (hostile daemon, or a repository symlink `x.pdf` to an SVG) ran on the API origin: fixed by POD-8674. HTML has `form-action 'none'` and `connect-src 'none'`, without forms or popups (POD-8720); no `frame-ancestors` (POD-8724) | `server/raw-file-headers.ts` |
| The daemon reads only inside the realpath sandbox | `apps/daemon/src/file-access.ts:274-287` |
| No signed file URLs are issued; purge delay covers any future lifetime | `server/modules/files/signed-url-lifetime.ts:9-37`, `server/server.ts` (`assertFileDelayCoversSignedUrls`) |
| Bucket keys only on writer pools | `cloud: infra/pools.ts` (`POOL_SECRETS`) |
| Client: markdown through DOMPurify (library default profile, which keeps forms, inputs and `<style>`, POD-8717) with an href hook; external links `noopener noreferrer`; reference links rewritten by a regex after sanitizing (POD-8716) | `apps/web/src/lib/markdown.ts:26-92,186-193` |
| Client: HTML preview `srcDoc` iframe, `sandbox="allow-scripts"` for artifacts with an injected CSP, otherwise no scripts | `apps/web/src/features/files/HtmlFilePanel.tsx:105,218-225`, `apps/web/src/features/files/html-preview-transform.ts:21-94` |
| Phone: markdown to native components; links http, https, mailto, tel, podium only; remote images load automatically (POD-8722). The HTML artifact WebView runs artifact script with no CSP, navigation limit or egress limit (POD-8719, `apps/mobile/src/components/ArtifactViewer.tsx`) | `apps/mobile/src/lib/markdown.ts:47-121`, `packages/protocol/src/links.ts:77,296` |
| Desktop: static capability is events only; remote grants scoped to the server origin; navigation guard on transport (https or loopback), not origin; external links to the OS browser. `move_server` and `save_server_identity` let page script move the grants and the session cookie (POD-8718) | `apps/desktop/src-tauri/capabilities/default.json`, `apps/desktop/src-tauri/src/main.rs:67-80,2568-2590`, `apps/desktop/src-tauri/src/bootstrap.rs:674-713,1551-1630` |

### B10 Platform (accounts, sign-in, invitations)

| Control | File |
|---|---|
| Sign-in: password; Google and GitHub when configured; no magic link | `cloud: packages/platform/src/identity.ts:312-316`, `cloud: packages/platform/src/config.ts:96-99` |
| Session cookie `__Secure-podium.session_token`: HttpOnly, Secure, SameSite=Lax, set host-only; retired domain cookie expired. The `__Secure-` prefix does not refuse a `Domain` cookie from a sibling host and the reader takes the first match (POD-8693) | `identity/runtime.ts:346-357,607-617`, `identity/retired-cookies.ts:4-12` |
| 30-day sign-in, daily renewal, no cookie cache | `identity/runtime.ts:34-37,309-312` |
| Tokens HMAC-signed, stored as SHA-256; secret at least 32 characters | `identity/secrets.ts:10-47`, `cloud: packages/platform/src/config.ts:61-62` |
| Origin gate: library handler, platform handler (credentialed CORS and non-GET), per state-changing route | `identity/core.ts:82-90`, `cloud: packages/platform/src/handler.ts:77-80,572-599` |
| Forwarding headers stripped before the library; client address from connection facts | `identity/core.ts:21-31,91-94`, `identity/runtime.ts:586-606` |
| Rate limits: the hosted web sign-in is the library route, limited to 3 per 10 s per IPv4 address or IPv6 /64 with no account key (POD-8590); the Podium sign-in budget (8 failures per identifier, 30 per source per 5 min) applies only to `signIn.password`; sign-up 5/h per address | `identity/runtime.ts:332-344`, `identity/sign-in.ts:19-20,164-172`, `cloud: packages/platform/src/abuse/index.ts:26-47` |
| Sign-up: Turnstile when configured; disposable and suppressed addresses refused | `cloud: packages/platform/src/abuse/index.ts:36-118`, `cloud: packages/platform/src/identity.ts:353-380` |
| Email verification required for workspace routes and workspace resolution | `cloud: packages/platform/src/handler.ts:86-98`, `identity/membership/workspace.ts:80-82` |
| Verify and reset tokens never in a URL query; reset revokes sessions; password re-checked at session creation | `identity/core.ts:97-187`, `identity/runtime.ts:261-269,386-411` |
| OAuth: provider must assert a verified email; linking needs a verified local email; OAuth tokens encrypted | `identity/runtime.ts:323-371,488-516` |
| Fresh sign-in (10 min) for email change, account deletion, organisation and workspace deletion | `cloud: packages/platform/src/fresh-sign-in.ts:6-12`, `account-email.ts:33-153`, `account-deletion.ts:20-102`, `organisation-rules.ts:96-158`, `workspace-deletion.ts:80-99` (all under `cloud: packages/platform/src/`) |
| Invitation: random token stored hashed, in the URL fragment; 7 days default, 30 max; single use; bound to the invited verified email; reissue revokes earlier | `identity/membership/operations.ts:62-64,136-144,372-437,497-529`, `identity/membership/statements.ts:384-390` |
| Role change, disable, remove: admin; at least one admin kept; not on oneself | `identity/membership/operations.ts:543-614` |
| Become-admin: organisation owner only, row lock | `cloud: packages/platform/src/workspace-memberships.ts:150-178` |
| Desktop handoff: PKCE-style verifier in a `__Host-` cookie; code 3 min, single use; 5 wrong verifiers deny; the new session's expiry is the source's, but revoking the source does not end it and its age restarts (POD-8686); redirect only to the app origin | `cloud: packages/platform/src/desktop-handoff.ts:23-102`, `identity/codes.ts:50-51,188-341` |
| Phone pairing: 256-bit code, 2 min, 12 failures per address per minute, HTTPS, account approves | `server/mobile-pairing-route.ts:19-41,208-295`, `identity/codes.ts:45` |
| Account recovery: `/members/recovery` on hosted follows `capabilities().passwordReset`, which becomes `admin-link` when the api pool has no mail secrets (POD-8690) | `server/member-routes.ts`, `identity/capabilities.ts` |
| Mail webhook: HMAC, 300 s window | `cloud: packages/platform/src/mail-events.ts:13-47` |
| Connect (self-hosted locator): Ed25519 per-use prefixes, 300 s skew, body hash, monotonic replay guard, private addresses refused | `cloud: apps/connect/src/signing.ts:13-93`, `cloud: apps/connect/src/worker.ts:135-348`, `cloud: apps/connect/src/checker.ts:48-93` |

### Secrets, logs and audit (across boundaries)

| Control | File |
|---|---|
| One random 32-byte data key per workspace; AES-256-GCM with AAD naming credential, type and version | `server/migrations/pg/schema.ts:3760-3774`, `packages/runtime/src/vault-envelope.ts:35-80` |
| Outside key from a file only; group- or world-readable refused; hosted writes it to a 0600 file and clears the env | `packages/runtime/src/vault-key.ts:43-148`, `cloud: apps/hosted-server/docker/pool-env.sh:28-58` |
| Hosted refuses to boot without the key file; a locked vault never mints a replacement | `cloud: apps/hosted-server/src/pool.ts:114-119`, `server/store.ts:450-453`, `server/modules/credentials/vault.ts:263-286` |
| `withSecret` lends a plaintext buffer, wiped when its callback settles; credential delivery keeps it until the frame encoder reads the secret. Server-secret getters wipe temporary decrypted buffers. JS strings required by provider APIs, parsed token sets, server-secret callers and JSON frames cannot be wiped and remain until GC. Process-memory or heap-snapshot access can still recover plaintext (POD-8750) | `server/modules/credentials/vault.ts`, `server/modules/credentials/attach-access.ts`, `server/store/server-secrets.ts` |
| Remaining plaintext sealed in place by a job | `server/modules/credentials/secrets-seal.ts`, `server/modules/credentials/secrets-seal-job.ts:14-25` |
| A secret never in a command row or file: delivered as start material at process start; refused offline, to an old daemon or over a plain link | `server/modules/sessions/session-run.ts:741-829`, `server/modules/credentials/attach-access.ts`; tests `server/modules/credentials/no-secret.test.ts` |
| Log scrubbing at the sink; hosted replaces seven content field names with lengths. Error messages and driver errors get pattern scrubbing only: driver errors carry bound values (POD-8741), and several token shapes are missed (POD-8752) | `packages/logger/src/scrub.ts:5-67`, `packages/logger/src/sinks.ts:136-148`, `server/server-errors.ts:102` |
| Client errors: generic answer with a reference id in production | `server/client-error-diagnostics.ts:17-147` |
| Workspace log context carries a principal kind, never a name; request id format checked | `server/workspace-log-context.ts:1-99` |
| Server product analytics: ids only, no titles (off at fd07ad9: no `PODIUM_CLOUD_POSTHOG_KEY` on the pools). Not so for client crashes forwarded through the server (POD-8739) or the browser snippet, which is on wherever its key is set: autocapture and exceptions carry customer text (POD-8740), and the account page sends secret-bearing URLs (POD-8736) | `cloud: apps/hosted-server/src/analytics.ts:105-187`, `cloud: apps/hosted-server/src/posthog.ts:97-108,205-209` |
| Settings audit: actor from the principal; system rows never name a human; detail redacted; 400-day retention | `server/store/settings-audit.ts:1-76,230-322` |
| Workspace purge deletes the vault key and sealed rows first | `server/modules/workspace-purge/purge-job.ts:13-14` |

## 6. Hosted-only switches, seen from an attacker

A hosted process derives every switch below from `startServer({ mode: 'hosted' })`, which the
pool root hard-codes (`cloud: apps/hosted-server/src/pool.ts:219`). No request input reaches
the mode (`apps/server/src/server-mode.ts:90-113`, `apps/server/src/server.ts:905`).

| Switch | Hosted value | Where an attacker would push, and the control | File |
|---|---|---|---|
| Self-update and restart | off | update procedures refused; self-update needs `selfUpdate` and a host machine; update scope can only narrow | `apps/server/src/modules/updates/handlers.ts:626-629`, `apps/server/src/installation.ts:633-650`, `apps/server/src/server.ts:891-892` |
| Installation signing key | never read or minted | hello answers carry no update key; daemons verify releases with their baked key; instance-trust targets refused | `docs/cloud/process-readiness.md`, `apps/server/src/server-mode.ts:110` |
| Server transfer | off | no journal or fence; server move refused without a host machine | `apps/server/src/server.ts:946-954`, `apps/server/src/modules/fleet/handlers.ts:369-371` |
| Local daemon (host machine) | none | `hostMachine` null; no host sign-in, control socket or host setup | `apps/server/src/server.ts:936-938`, `apps/server/src/server-mode.ts:98-107` |
| Host-local trust | off | same-machine fact needs a host machine; no loopback trust | `apps/server/src/server.ts:943-945`, `apps/server/src/identity/member-of-request.ts:181` |
| Password reset by admin link | decided by whether mail is configured, not by the shared account scope (POD-8690) | a missing mail secret turns it on | `packages/identity/src/capabilities.ts:16` |
| Earliest-admin default and setup routes | off | `/trpc` setup bootstrap unreachable | `apps/server/src/server.ts:2183-2194` |
| Trusted proxy hops | from options or env only, 0 to 16 | a client cannot raise it; the front overwrites `X-Forwarded-For` and sets `X-Forwarded-Proto` | `apps/server/src/listen-options.ts:36-46`, `apps/server/src/server.ts:868-876` |
| `.well-known` and locate proof | not registered | no self-hosted locator proof on a hosted host | `apps/server/src/server.ts:1690` |
| api and machine in one process | refused | role parse; pool root allows one role | `packages/runtime/src/config.ts:2688-2701`, `cloud: apps/hosted-server/src/pool.ts:67-89` |

## 7. The hostile daemon: every input the server parses

A hostile daemon is a machine enrolled in a workspace whose owner controls every byte it
sends. This section lists every message the server parses from one, with the size and
shape check that applies. "Frame cap" means the field has no limit of its own and is
bounded only by the plane's frame limit in the first table. Short paths: `protocol/` is
`packages/protocol/src/messages/`, `server/` is `apps/server/src/`.

### 7.1 Limits on every daemon frame

| Check | File |
|---|---|
| Native frame limit `maxPayloadLength = DAEMON_MESSAGE_BYTES` (about 4.06 MiB) | `server/live/gateway/ws-server.ts:604`, `server/server.ts:2624`, `server/gateway/socket-limits.ts:16` |
| Per-plane limit before the meter: 1 MiB before admission (`CLIENT_MESSAGE_BYTES`), `REPORT_MESSAGE_BYTES` after; only `machineQueryAnswer` and `machineCommandFileWrite` text frames may be larger; others close with 1009. The envelope type of an over-size frame is read with a full `JSON.parse` before the meter (`server/gateway/ws-send.ts:170`, POD-8714) | `server/gateway/socket-limits.ts:8-61`, called at `server/live/gateway/ws-server.ts:799` |
| Frames queued before admission: one | `server/live/gateway/ws-server.ts:802-806`, `server/live/gateway/daemon-socket.ts:76` |
| Hello deadline 10 s | `server/gateway/socket-limits.ts:11` |
| Frame rate 500/s per link, held frames up to 32 MiB, then close 4431. It counts frames, not bytes or work: compressible ~1 MiB frames cost ~1 KiB on the wire, handlers run unawaited, the per-machine report chain has no bound, and exempt workspaces are unmetered (POD-8714) | `server/gateway/daemon-frame-meter.ts:27`, `server/workspace-rates.ts:51`, `server/live/gateway/ws-server.ts:484-498` |
| Daemon links per workspace; unauthenticated sockets count against it (POD-8728) | `server/live/gateway/ws-server.ts:454-462` |
| Terminal output 4 MiB/s per workspace | `server/modules/sessions/terminal.ts:719`, `server/workspace-rates.ts:53` |
| Binary envelope: metadata 16 KiB, `sourceFrames` 65,536 | `packages/protocol/src/binary-envelope.ts:14-17` |
| Id fields at most 4096 characters | `packages/model/src/ids/brands.ts:9,47` |
| Every `/daemon` application frame is parsed by one discriminated union | `packages/protocol/src/daemon.ts:61`, union at `protocol/daemon.ts:61-129`, dispatch at `server/live/gateway/daemon-mux.ts:113-193` |

### 7.2 Who the daemon is

| Check | File |
|---|---|
| The workspace is fixed when the socket opens; the hosted edge takes a workspace id, never a slug | `server/workspace-edge.ts:841-886` |
| First frame checked against the workspace's own store. Three shapes are admitted to the full handshake without proof (unknown kind, `machineToken` without hint, `machineKey` naming any existing machine), so a refused caller can cost more than one store open (POD-8728) | `server/gateway/daemon-admission.ts:62-115` |
| Machine key challenge binds machine, installation, connection and nonce; ed25519 verify; revoked or superseded rows refused | `server/handshake/envelope.ts:120-150`, `server/modules/machines/enrollment.ts:301-314` |
| The principal comes from the acceptor, never from a frame; a second hello is refused | `server/live/gateway/daemon-socket.ts:296-306,425-436` |
| A revoke closes the socket | `server/live/gateway/daemon-socket.ts:295-306` |
| Pairing cannot take an existing machine id | `server/modules/machines/enrollment.ts:137-162,218-227` |
| Machine pair code: 40 bits, 10 minutes, single use, mint 5/min per (workspace, minting member), redeem 120/min per workspace; failed admissions 10/min per exact address, covering only the read-only check and the suspended proof (POD-8731) | `server/hub/pairing.ts:10-122`, `server/admission-refusals.ts:6-100` |

### 7.3 Machine reports (`machineReports` frame)

Batch: 1 to 256 items, `kind` 1 to 128 characters, `body` unknown until its kind checks it
(`protocol/machine-reports.ts:81,163`). Per item, in `applyBatch`: an unknown kind is refused
(`server/modules/machine-reports/service.ts:440`); the body's JSON bytes are checked against
the kind's `maxBytes` before the shape (`service.ts:464`); then the kind's schema
(`service.ts:468`); a session subject must be a session this machine owns, read in one batch
(`service.ts:492`, `server/modules/sessions/lifecycle.ts:1042-1050`). A machine subject is
always the authenticated machine. The default body limit is 64 KiB
(`protocol/machine-reports.ts:85`).

| Kind | Schema | Server definition | Subject | Body limit |
|---|---|---|---|---|
| machineQuota | `protocol/machine-reports.ts:229` | `server/modules/machine-reports/definitions.ts:73` | machine | 64 KiB |
| machineQuotaHistory | :234 | :78 | machine | 64 KiB |
| sessionAgentState | :240 | :84 | session, owned | 64 KiB |
| sessionObserverIdentity | :246 | :92 | session, owned | 64 KiB |
| sessionProviderRebound | :252 | :98 | session, owned | 64 KiB |
| sessionEnded | :258 | :105 | session, owned; machine checked again in `server/modules/sessions/daemon-lifecycle.ts:566` | 64 KiB |
| machineCommandStarted | :264 | :114 | machine; command must be this machine's (`server/store/machine-commands.ts:748`) | 64 KiB |
| machineCommandProgress | :273 | :129 | machine (`server/store/effects.ts:1274`) | 1 KiB |
| machineCommandResult | :280 | :135 | machine (`server/store/machine-commands.ts:757`) | 72 KiB |
| sessionTitle | :287 | :141 | session, owned | `SESSION_TITLE_REPORT_MAX_BYTES` |
| repositoryCheckouts | :294 | :292 | machine | `REPOSITORY_CHECKOUTS_REPORT_MAX_BYTES` |
| gitRefTip | :301 | :220 | machine | 8 KiB |
| sessionActivity | :311 | :157 | session, owned | `SESSION_ACTIVITY_REPORT_MAX_BYTES` |
| sessionContextUse | :318 | :148 | session, owned | 1 KiB |
| sessionModel | :328 | :170 | session, owned | `SESSION_MODEL_REPORT_MAX_BYTES` |
| sessionMode | :335 | :179 | session, owned | `SESSION_FACT_REPORT_MAX_BYTES` |
| sessionColor | :342 | :188 | session, owned | `SESSION_FACT_REPORT_MAX_BYTES` |
| sessionAuth | :349 | :197 | session, owned | 64 KiB |
| machineInventory | :358 | :235 | machine | `MACHINE_INVENTORY_REPORT_MAX_BYTES` |
| machineHarnessDescriptors | :365 | :250 | machine | `MACHINE_HARNESS_DESCRIPTORS_REPORT_MAX_BYTES` |
| sessionCwd | :375 | :211 | session, owned | `SESSION_CWD_REPORT_MAX_BYTES` |
| machineHarnessVersion | :382 | :258 | machine | 64 KiB |
| machineDiagnostic | :388 | :265 | machine | 12 KiB |
| machineModels | :394 | :272 | machine | `MACHINE_MODELS_REPORT_MAX_BYTES` |
| foundConversation | :401 | :278 | machine | 64 KiB |
| conversationScanDiagnostics | :408 | :286 | machine | 64 KiB |

Review verdict (POD-8683): every kind holds for ownership. Per item the order is count by kind,
the repeat check, the kind lookup, the byte check, the schema; the count is keyed by the
daemon's `kind` string with no bound (POD-8730). Machine-subject kinds that name other objects
were checked: `gitRefTip` only for a ref in this machine's watch list
(`server/modules/issues/git-ref-watch.ts:214-222`); `foundConversation` keyed by this machine
(`server/modules/memory/service.ts:146-175`), with no bound on its number of rows;
`machineInventory` sign-in effects only for this machine's open attempts
(`server/modules/credentials/sign-in-attempts.ts:452`). `sessionCwd` feeds the relay scope by
path (POD-8732).

### 7.4 Machine query answers (`machineQueryAnswer` frame)

An answer is taken only for a pending query of this machine on this link
(`server/modules/machine-queries/service.ts:395`). Its JSON bytes are checked against the
kind's `maxAnswerBytes` (`service.ts:957`), then the kind's `answer` schema (`service.ts:966`).
An answer relayed through the pipe is parsed again (`server/modules/machine-queries/pipe.ts:436-438`).
Default limit 64 KiB, hard limit 4 MiB (`protocol/machine-queries.ts:75,77`). Kinds are
registered at `server/modules/machine-queries/kinds.ts:77-121`.

| Kind | Schema | Answer limit | Asked by |
|---|---|---|---|
| login.export | `protocol/machine-queries.ts:349` | 4 MiB | server; carries a secret, crosses only a private pipe (`service.ts:880`) |
| login.install | :358 | 4 KiB | server |
| login.sandbox-export | sandboxLoginExport | 4 MiB | server |
| login.sandbox-install | sandboxLoginInstall | 4 KiB | server |
| codex.complete | :367 | 1 MiB | server |
| session.snapshot | :375 | 64 KiB | server |
| checkout.scan | :385 | 4 MiB | server |
| machine.refresh | :400 | 64 B | member, server |
| git.read | :413 | `GIT_READ_ANSWER_BYTES` | member, server |
| git.state | :421 | 1 MiB | server |
| file.search | :433 | 512 KiB | member, server |
| file.list | :446 | 512 KiB | member, server |
| file.read | :458 | 4 MiB | member, server |
| file.asset | :488 | 4 MiB; `contentType` is any string (:495), and an honest daemon's type is attacker-chosen through a symlink; the server's header rule, not the schema, makes it safe (POD-8674) | server |
| github.status | :503 | 64 KiB | member, server |
| github.list | :510 | 512 KiB | member, server |
| host.memory-breakdown | :522 | 512 KiB | member, server |
| host.disk-reclaim-estimate | :530 | 64 KiB | server |
| harness.home-info | :537 | 64 KiB | member, server |
| harness.changes | :544 | 512 KiB | member, server |
| transcript.read | :559 | 4 MiB | server |
| transcript.mirror-read | :579 | 2 MiB | server |
| transcript.context | :608 | 512 KiB | server |
| session.context-read | :621 | 512 KiB | server |
| usage.read | :634 | 4 MiB | server |
| transcript.paths | :651 | 64 KiB | server |
| desktop.sign-in-summary | :664 | 4 KiB | member |
| desktop.act | :680 | 4 MiB | control |
| dir.browse | :687 | 512 KiB | member, server |
| test.echo, test.control | :711, :730 | 1 KiB | tests only |

Review verdict (POD-8683): every kind holds (pending-query match on machine and link, byte
limit, schema), except `file.asset`'s content type (POD-8674, fixed). Every answer frame over
about 1.06 MiB is parsed once to read its type before the meter, pending or not (POD-8714).

### 7.5 Every other daemon frame

Ownership: whether the server checks that a session named in the frame belongs to the
sending machine.

| Frame | Schema | Size and shape | Ownership |
|---|---|---|---|
| peerHello (before auth) | `protocol/handshake/envelope.ts` | code 32; secret, token, delegation/session reference and proof installation/connection ids 4096; machine hints and claimed machine id 128 with ASCII letters, digits, dot, underscore or hyphen; hostname/name 255; public keys, signatures and proof nonce capped; `bindingSessionIds` and `caps` count-bounded; other claims/build frame cap only | n/a |
| pair, hello (old) | `protocol/daemon-handshake.ts:5-21` | refused as an old version (`server/gateway/daemon-admission.ts:49-58`) | n/a |
| oauthLoopbackCallback | `protocol/oauth-loopback.ts:25` | strict, every field capped | machine |
| agentRelayRequest | `protocol/issues.ts:13` | `requestId`, `router`, `proc` frame cap; `input` unknown, checked per procedure | session owned by sender (`server/modules/issues/session-principals.ts:79-87`) |
| sessionResumeRef | `protocol/daemon.ts:42` | `kind` 4096, `value` 256 KiB | checked (`server/modules/sessions/session-binding.ts:47`) |
| updateStatus | `protocol/update.ts:79` | strings frame cap; `percent` 0-100 | machine |
| bind | `protocol/terminal.ts:823` | `cmd`, `cwd`, `configureFields`, `driverId` frame cap; geometry has no maximum | **none** (`server/modules/sessions/daemon-lifecycle.ts:346-470`; a parked target is loaded first), POD-8727; geometry unbounded, POD-8729 |
| geometryApplied | `protocol/terminal.ts:772` | geometry has no maximum | **none** (`daemon-lifecycle.ts:1180-1208`), POD-8727, POD-8729 |
| driverSelected | `protocol/terminal.ts:732` | frame cap | **none** (`daemon-lifecycle.ts:1151-1178`), POD-8727 |
| agentFrame, agentFrameBatch | `protocol/terminal.ts:903,909` | frame cap; output rate | checked (`daemon-lifecycle.ts:1113-1119`) |
| ptyOutput, ptyPicture (binary) | `packages/protocol/src/binary-envelope.ts:58` | report frame cap; refused before auth or without the capability (`daemon-socket.ts:217-231`) | checked (`daemon-lifecycle.ts:1113-1119`) |
| agentExit | `protocol/terminal.ts:406` | shape | **none** (`daemon-lifecycle.ts:258-300`; no `observerGeneration` skips the lease check), POD-8727 |
| spawnError | `protocol/terminal.ts:915` | `message` frame cap | **none** (`daemon-lifecycle.ts:486-510`), POD-8727 |
| reattachFailed | `protocol/terminal.ts:920` | `reason` frame cap, cut to 2000 when stored | **none** (`daemon-lifecycle.ts:516-550`), POD-8727 |
| sessionKillResult | `protocol/terminal.ts:937` | frame cap | checked (`daemon-lifecycle.ts:1248`) |
| agentContext | `protocol/terminal.ts:947` | `percent` 0-100 | **none** (`server/modules/sessions/daemon-projection.ts:370-377`), POD-8727, POD-8725 |
| transcriptDelta | `protocol/transcript.ts:13` | items and item strings frame cap; 12,000 items kept in memory with no byte bound (`server/modules/sessions/transcript-merge.ts:3`, POD-8725) | **none** (`daemon-projection.ts:381-400`), POD-8725 |
| hostMetrics | `protocol/host.ts:41` | frame cap | machine |
| sessionOpenUrl | `protocol/browser-open.ts:21` | `url` must parse; no scheme allowlist, no length limit, pending requests unbounded (POD-8723) | checked (`daemon-lifecycle.ts:1135`) |
| sessionOpenUrlResult | `protocol/browser-open.ts:56` | frame cap | checked (`server/gateway/browser-open.ts:86`) |
| serverTransferResult, serverEndpointResult | `protocol/server-transfer.ts:297,251` | mostly capped | machine; hosted has no transfer (section 6) |
| runtimeQueueDrainAbandoned | `protocol/runtime.ts:1119` | `turnIds` frame cap | checked (`daemon-lifecycle.ts:1279`) |
| runtimeInteractionAsked, runtimeEvent, runtimeFineEvent | `protocol/runtime.ts:1140,1151,1160` | per schema | checked (`daemon-lifecycle.ts:1274,1320,1347`) |
| daemonLogBatch | `protocol/fleet-logs.ts:93` | 500 records, fields capped, extra keys frame cap | machine |
| topicPublish | `packages/protocol/src/planes/topics.ts:553` | key 3-512; payload checked by the topic's schema (`server/gateway/topic-ingress.ts:35`) | checked (`topic-ingress.ts:31`) |
| machineSettingsHeld | `protocol/machine-settings.ts:117` | `settings`, `scopeId` frame cap; `reason` 1000 | rows keyed to the machine |
| machineCommandsReceived, machineReportsState | `protocol/machine-commands.ts:903`, `protocol/machine-reports.ts:113` | `databaseId` frame cap | machine |
| machineSessionsHeld | `protocol/machine-sessions-held.ts:84` | arrays frame cap | only this machine's rows (`server/modules/sessions/machine-reconciler.ts:296-297`) |
| sessionStartMaterialRequest | `protocol/session-run.ts:380` | all fields capped | command must be this machine's (`server/modules/sessions/session-run.ts:766`) |
| machineCommandFileRead, machineCommandFileWrite | `protocol/machine-command-files.ts:50,94` | fully capped (name regex, 1 MiB part, sha) | `server/modules/machine-commands/command-file-reads.ts:54`, `command-file-writes.ts:36` |
| `/machine` plane: machineReport, updateStatus, updateSpaceResult | `protocol/update.ts:111,79,15` | frame cap; `volumes` 16 | slot holder (`daemon-socket.ts:665`) |

The rows first marked REVIEW were resolved by the hostile-daemon reviewer (POD-8683): all eight
have no owner check, so a daemon can end, relabel or write into other members' sessions in its
workspace (POD-8727). `agentRelayRequest` takes its scope from a daemon-reported cwd by path
(POD-8732). `daemonLogBatch` files are per workspace and machine, sanitised, 10 MB x 5
(`packages/runtime/src/forwarded-log-files.ts:20-40`).

### 7.6 Terminal output in the client

The server forwards terminal bytes unchanged (`server/modules/sessions/terminal.ts:699-728`).
The client is xterm.js (`packages/terminal-client/src/terminal-view.ts:171-195`). OSC 52
clipboard reads are refused. A write is tried at once (it succeeds where the browser allows a
write without a gesture) and otherwise held until the viewer's next gesture in the pane: either
way a daemon or repository content can replace another member's clipboard without a sign
(`terminal-view.ts:233-237,823-850`, POD-8721). xterm.js's built-in OSC 8 link provider allows
http(s) only and confirms with the full URI. Geometry has no client clamp (POD-8729). Parser
replies go back as input to the asking session only (`terminal-view.ts:633`); URL links
match http and https only (`packages/terminal-client/src/url-link-provider.ts:15`). A
`sessionOpenUrl` opens after the member confirms a toast that shows only the host, with no scheme allowlist
(`apps/web/src/app/BrowserOpenOverlay.tsx:47-56`, POD-8723).

## 8. Not covered at this read

- Payment webhooks: none in podium-cloud `main` at fd07ad9. The only inbound webhook is the
  mail provider's (`cloud: packages/platform/src/mail-events.ts`).
- Support access (POD-8549): in review, not landed.
- Connect's stable link: an installation id is not bound to its key, so it can be registered again after the 90-day purge (POD-8691).
Payment webhooks and support access are the scope of the external penetration test (POD-8571).
