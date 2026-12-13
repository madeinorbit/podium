import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { createLogger } from '@podium/logger'

const log = createLogger('daemon:workspace-link')

export const WORKSPACE_GONE_AFTER_MS = 24 * 60 * 60_000

/** Local evidence about one previously admitted link, never an agent/session lifecycle. */
export function workspaceLinkState(options: {
  dir: string
  serverUrl: string
  workspaceId?: string
  previouslyAdmitted?: boolean
  now?: () => number
}) {
  const { dir, serverUrl, workspaceId } = options
  const key = createHash('sha256')
    .update(JSON.stringify([serverUrl, workspaceId ?? null]))
    .digest('hex')
  const path = join(dir, 'run', `workspace-link-${key}.json`)
  const now = options.now ?? Date.now
  let admitted = options.previouslyAdmitted === true
  let missingSince: number | undefined
  let deleted = false
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8'))
    if (saved.serverUrl === serverUrl && saved.workspaceId === workspaceId) {
      admitted ||= saved.admitted === true
      deleted = saved.deleted === true
      if (typeof saved.missingSince === 'number' && Number.isFinite(saved.missingSince))
        missingSince = saved.missingSince
    }
  } catch {
    // Missing/corrupt evidence never authorizes a 404 erasure.
  }
  const save = () => {
    try {
      mkdirSync(join(dir, 'run'), { recursive: true })
      const temporary = `${path}.${process.pid}.tmp`
      writeFileSync(
        temporary,
        JSON.stringify({ serverUrl, workspaceId, admitted, missingSince, deleted }),
        { mode: 0o600 },
      )
      renameSync(temporary, path)
    } catch (error) {
      // Local state I/O cannot shut down the agents served by this daemon.
      log.warn('could not persist workspace link evidence', { err: error })
    }
  }
  return {
    get deleted() {
      return deleted
    },
    get hasAdmission() {
      return admitted
    },
    admitted() {
      if (admitted && missingSince === undefined) return
      admitted = true
      missingSince = undefined
      save()
    },
    /** Inconclusive or different replies break a continuous run of not-found answers. */
    answered(notFound: boolean) {
      if (!notFound || !admitted || !workspaceId) {
        if (missingSince !== undefined) {
          missingSince = undefined
          save()
        }
        return false
      }
      const at = now()
      if (missingSince === undefined || at < missingSince) {
        missingSince = at
        save()
      }
      return at - missingSince >= WORKSPACE_GONE_AFTER_MS
    },
    delete() {
      if (deleted) return
      deleted = true
      save()
    },
  }
}

/** Bun's native ws omits unexpected-response. Repeat only a failed upgrade,
 * without a credential or hello, so the very same route can expose its 404.
 * A suspended workspace upgrades successfully and therefore never counts as gone. */
export function probeWorkspaceRefusal(
  endpoint: string,
): Promise<'not-found' | 'deleted' | undefined> {
  const url = new URL(endpoint)
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
  return new Promise((resolve) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
    })
    const finish = (refusal?: 'not-found' | 'deleted') => {
      request.destroy()
      resolve(refusal)
    }
    request.setTimeout(10_000, () => finish())
    request.on('upgrade', (_response, socket) => {
      socket.destroy()
      finish()
    })
    request.on('error', () => finish())
    request.on('response', (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => {
        body += chunk
        if (body.length > 65_536) finish()
      })
      response.on('error', () => finish())
      response.on('end', () => {
        try {
          const error = JSON.parse(body)?.error
          finish(
            response.statusCode === 404 && error === 'workspace_not_found'
              ? 'not-found'
              : response.statusCode === 410 && error === 'workspace_deleted'
                ? 'deleted'
                : undefined,
          )
        } catch {
          finish()
        }
      })
    })
    request.end()
  })
}
