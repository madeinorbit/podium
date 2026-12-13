/**
 * AN ANSWER TYPED INTO A RESIDENT SESSION (POD-8167): the interaction aggregate's delivery and the
 * tray's answer to an issue member's question. The machine process builds it over its resident
 * sessions (`live/relay.ts`) and passes it to the api services' calls that type an answer
 * (`interactions.answer`, `issueCommands.forEffectRun`); no other process holds one.
 *
 * Declared here, outside `live/`: the `session.answer` kind's file, which a request reaches,
 * names it for its run half (`modules/effects/run-parts.ts`).
 */
import type { IssueCommandDeps } from '../issues/command-ctx'
import type { InteractionDelivery } from './service'

export interface LiveAnswers extends InteractionDelivery {
  readonly answerSessionQuestion: NonNullable<IssueCommandDeps['answerSessionQuestion']>
}
