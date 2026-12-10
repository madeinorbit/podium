/**
 * A MODEL TURN ON A MACHINE'S CODEX SIGN-IN, AS A MACHINE QUERY (`codex.complete`, POD-8028).
 *
 * Podium's own model calls on a ChatGPT login (`complete.ts`, route `on-machine`) run on the
 * machine whose Codex home holds the login: its daemon makes the call with its own token and
 * answers only the model's text and tool calls. Asked by server code only, so the kind has no
 * `mayAsk`; not secret, because the request holds a prompt, not a credential. Neither the prompt
 * nor the answer is saved or logged by the transport.
 *
 * The kind is defined at module load. `relay.ts` and the link-less query service
 * (`machine-queries/without-links.ts`) import this module, so every server role defines it and
 * the background worker can ask it too.
 */
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { defineQueryKind } from '../machine-queries/kinds'

defineQueryKind({ kind: MACHINE_QUERY_KINDS.codexComplete })
