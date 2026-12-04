// A real SQLite connection on another thread, standing in for Expo's native queue.
// This measures scheduling at the driver boundary, not Hermes or iOS performance.

import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'

const db = new DatabaseSync(workerData.file)
const statements = new Map()
let nextStatement = 0
let heldCommit
let holdCommit = false
let failSql
let failAfter = 0
let matches = 0
const reply = (id, value) => parentPort.postMessage({ id, value })
const fail = (id, error) => parentPort.postMessage({ id, error: String(error.message ?? error) })
parentPort.on('message', ({ id, method, sql, params, statement, after }) => {
  try {
    if (method === 'holdCommit') {
      holdCommit = true
      return reply(id)
    }
    if (method === 'releaseCommit') {
      holdCommit = false
      const pending = heldCommit
      heldCommit = undefined
      if (pending) {
        db.exec('COMMIT')
        reply(pending.id)
      }
      return reply(id)
    }
    if (method === 'fail') {
      failSql = sql
      failAfter = after ?? 0
      matches = 0
      return reply(id)
    }
    if (method === 'prepare') {
      const handle = ++nextStatement
      statements.set(handle, { query: db.prepare(sql), sql })
      return reply(id, handle)
    }
    if (method === 'finalize') {
      statements.delete(statement)
      return reply(id)
    }
    if (method === 'close') {
      db.close()
      return reply(id)
    }
    const source = sql ?? statements.get(statement)?.sql
    if (failSql && source?.includes(failSql) && matches++ === failAfter) {
      failSql = undefined
      throw new Error('SQLITE_FULL: injected native write denial')
    }
    if (method === 'exec') {
      if (sql === 'COMMIT' && holdCommit) {
        heldCommit = { id }
        parentPort.postMessage({ event: 'commit-held' })
        return
      }
      db.exec(sql)
      return reply(id)
    }
    reply(id, statements.get(statement).query[method](...params))
  } catch (error) {
    fail(id, error)
  }
})
