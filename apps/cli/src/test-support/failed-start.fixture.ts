/** A process whose daemon or server start fails, or whose daemon throws once it runs (POD-9188). */
import { main } from '../cli'

const failure = process.env.FIXTURE_FAILURE
const fail = (message: string): never => {
  throw new Error(message)
}

// The compiled entry has no catch of its own around `main`; neither has this one.
await main(async () => ({
  async startServer({ port }) {
    if (failure === 'server-database-busy')
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
    if (failure === 'server') fail('the server fixture cannot start')
    return { port, recoveryOnly: false, async close() {} }
  },
  isAddressInUseError: () => false,
  isNewerDaemonDatabase: () => failure === 'daemon-newer-database',
  async startDaemon() {
    if (failure === 'daemon' || failure === 'daemon-newer-database')
      fail('the daemon fixture cannot start')
    setTimeout(() => {
      setTimeout(() => console.log('fixture:survived'), 200)
      fail('a later stray throw')
    }, 50)
    return { async close() {} }
  },
}))
