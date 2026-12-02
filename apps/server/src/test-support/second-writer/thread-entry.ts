/**
 * THE SECOND WRITER AS A WORKER THREAD (POD-7704): a thread of the test's process with its own
 * connection to the server's SQLite file. Its options come in `workerData`; its commands and
 * replies travel over `parentPort`. See `host.ts`.
 */

import { parentPort, workerData } from 'node:worker_threads'
import { asWorkspaceId } from '@podium/model'
import {
  memoryNow,
  type SecondWriterCommand,
  SecondWriterHost,
  type SecondWriterOptions,
  type SecondWriterReply,
} from './host'

const port = parentPort
if (port === null) throw new Error('the second writer thread needs a parent port')
const raw = workerData as SecondWriterOptions
const send = (reply: SecondWriterReply) => port.postMessage(reply)
const host = await SecondWriterHost.open(
  { ...raw, workspaceId: asWorkspaceId(raw.workspaceId) },
  send,
)
// A worker's `performance.now()` starts with the worker: this is the thread's whole start-up.
send({ type: 'ready', startupMs: performance.now(), memory: memoryNow() })

port.on('message', (command: SecondWriterCommand) => {
  void host.handle(command).then(
    (value) => {
      send({ type: 'done', id: command.id, value })
      if (command.type === 'close') port.close()
    },
    (error: unknown) =>
      send({
        type: 'done',
        id: command.id,
        error: error instanceof Error ? (error.stack ?? error.message) : String(error),
      }),
  )
})
