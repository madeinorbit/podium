/**
 * Pulled-sequence framing primitives for the gateway's ordered client send pump.
 */

/** The message shape carried by a pulled send sequence (the PlaneSink send payload). */
export type GatewaySendMessage = Parameters<import('./plane-liveness').PlaneSink['send']>[0]

/**
 * An already-framed BINARY message inside a pulled sequence (POD-4912): a
 * viewer's catch-up is a picture and a tail of binary PTY envelopes, served in
 * order with the JSON around them. Written with the socket's `sendBinary`.
 */
export class SequenceBinary {
  constructor(readonly bytes: Uint8Array) {}
}

/** A lazy producer of ordered messages: asked for the next one only when the
 * pump has room to prepare it. `undefined` ends the sequence. */
export interface SendSequenceSource<M extends GatewaySendMessage = GatewaySendMessage> {
  next(): M | SequenceBinary | undefined
}
