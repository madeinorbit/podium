/**
 * THE LOGIN COPY'S TWO MACHINE QUERIES ON THE SERVER (POD-8027). Both are secret and asked by
 * server code only (the login copy job, `login-copy-job.ts`), so they have no `mayAsk`. Each goes
 * only over a daemon link that accepted the identity guard: a daemon that cannot keep a
 * different login in place must never be asked to export or install one. The secret rule (a link
 * judged safe for a login file now, a private pipe between server processes) is the query
 * service's own (`machine-queries/service.ts`).
 */
import { CAP_CREDENTIAL_IDENTITY_GUARD, MACHINE_QUERY_KINDS as K } from '@podium/protocol'
import { defineQueryKind } from '../machine-queries/kinds'

defineQueryKind({ kind: K.loginExport, linkCapability: CAP_CREDENTIAL_IDENTITY_GUARD })
defineQueryKind({ kind: K.loginInstall, linkCapability: CAP_CREDENTIAL_IDENTITY_GUARD })
// The two steps for a member's own cloud sandbox (POD-9336): secret like the others. A daemon that
// does not know them refuses them, so it can never answer with a whole login.
defineQueryKind({ kind: K.sandboxLoginExport })
defineQueryKind({ kind: K.sandboxLoginInstall })
defineQueryKind({ kind: K.sandboxSetupExport })
defineQueryKind({ kind: K.sandboxSetupInstall })
