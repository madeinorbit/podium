# apps/server/src/hub/ — hub-only modules

The core/hub module boundary (docs/offline-sync-architecture.md §4,
docs/spec/node-hub-sync.md §2.4): code that only makes sense when this server
acts as a HUB — the rendezvous point other machines and nodes dial into
(inbound daemon pairing, fleet management, node provisioning) — lives here.
Everything else under `apps/server/src` is `core`: what a single-user node
needs, including DIALING an upstream hub (`upstream.ts` is core; *accepting*
new machines is hub).

**The rule: core never imports from `hub/`; nothing imports `cloud/`** (the
private SaaS module composes in at build time, never by path). Hub modules may
import core freely. The mapping and its exemptions — composition roots
(`server.ts`, `router.ts`, `index.ts`) and test files — are declared in
`../roles.ts`, and enforced twice from that one manifest: by this package's
vitest suite (`import-boundary.ts` / `import-boundary.test.ts`) and by the
repo-wide `scripts/check-boundaries.ts` lint (rule 6, `bun run lint:boundaries`).

Residents:

- `pairing.ts` — short-lived single-use pairing codes for new daemons, saved as
  hashed rows of the workspace (`store/machine-pairing-codes.ts`, POD-7998), so a
  code minted by one server process is redeemed once by any other and survives a
  restart; only its two rate limits count per process. Core
  (`modules/machines/service.ts`) consumes it through the structural
  `PairingCodes` interface; server assembly injects a `PairingManager` only
  when the hub role is active.
- `machines-join.ts` — the copy-paste join command minted for a new machine.
