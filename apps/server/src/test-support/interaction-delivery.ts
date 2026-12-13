/**
 * AN INTERACTION SERVICE AS THE MACHINE PROCESS CALLS IT (POD-8167).
 *
 * The api services' interaction aggregate holds no delivery: the machine process passes its
 * resident sessions' delivery (`LiveAnswers`, `live/relay.ts`) to each call that may type an
 * answer. A test that drives the aggregate as the machine process wraps it here, so each such
 * call carries the test's delivery unless the call names its own.
 */
import type { InteractionDelivery, InteractionService } from '../modules/interactions/service'

/** The calls that take the machine process's delivery as their last argument. */
const DELIVERED_LAST = new Set<PropertyKey>([
  'answer',
  'answerChoices',
  'onStateChanged',
  'onTurnEvent',
  'onInteractionResolved',
])

export function deliveringThrough(
  service: InteractionService,
  delivery: InteractionDelivery,
): InteractionService {
  return new Proxy(service, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target)
      if (typeof value !== 'function') return value
      if (DELIVERED_LAST.has(key)) {
        return async (input: unknown, given?: InteractionDelivery) =>
          await value.call(target, input, given ?? delivery)
      }
      if (key === 'ask') {
        return async (input: { delivery?: InteractionDelivery }) =>
          await value.call(target, { delivery, ...input })
      }
      return value.bind(target)
    },
  })
}
