/** A refused step: an HTTP status, a stable code and a plain sentence. Never a secret. */
export class ImportRefusal extends Error {
  constructor(
    readonly status: 400 | 401 | 404 | 409 | 413 | 422 | 429 | 503,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'ImportRefusal'
  }
}
