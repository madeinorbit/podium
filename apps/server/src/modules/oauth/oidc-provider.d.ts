/**
 * The subset of oidc-provider 9.13.3 that `modules/oauth` uses (the package ships
 * no types). Kept deliberately loose: configuration is an object the library
 * validates itself at construction, and the shapes here are only the ones the
 * module reads back.
 */
declare module 'oidc-provider' {
  import type { IncomingMessage, ServerResponse } from 'node:http'

  export interface InteractionDetails {
    uid: string
    params: Record<string, unknown>
    prompt: { name: string; reasons: string[]; details: Record<string, unknown> }
    session?: { accountId?: string; uid?: string }
    grantId?: string
    lastSubmission?: Record<string, unknown>
    exp: number
  }

  export interface ClientRecord {
    clientId: string
    clientName?: string
    redirectUris?: string[]
    clientIdMetadataDocument?: boolean
    grantTypeAllowed(type: string): boolean
    metadata(): Record<string, unknown>
  }

  export interface GrantInstance {
    addOIDCScope(scope: string): void
    addResourceScope(resource: string, scope: string): void
    save(ttl?: number): Promise<string>
  }

  export interface ProviderContext {
    oidc?: { client?: ClientRecord; params?: Record<string, unknown> }
  }

  export default class Provider {
    constructor(issuer: string, configuration: Record<string, unknown>)
    readonly issuer: string
    callback(): (req: IncomingMessage, res: ServerResponse) => void
    interactionDetails(req: IncomingMessage, res: ServerResponse): Promise<InteractionDetails>
    interactionFinished(
      req: IncomingMessage,
      res: ServerResponse,
      result: Record<string, unknown>,
      options?: { mergeWithLastSubmission?: boolean },
    ): Promise<void>
    on(event: string, listener: (...args: unknown[]) => void): this
    Grant: new (init: {
      accountId: string
      clientId: string
    }) => GrantInstance
    Client: { find(id: string): Promise<ClientRecord | undefined> }
  }

  export namespace errors {
    class OIDCProviderError extends Error {
      error: string
      error_description?: string
      status: number
    }
    class InvalidTarget extends OIDCProviderError {
      constructor(description?: string)
    }
    class AccessDenied extends OIDCProviderError {
      constructor(description?: string)
    }
    /** `invalid_grant`; the argument is the error's detail (shown to the client). */
    class InvalidGrant extends OIDCProviderError {
      constructor(detail?: string)
    }
  }
}
