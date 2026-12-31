/**
 * NO TRANSACTION OUTLIVES THE PAGE THAT IS LEFT (POD-9596).
 *
 * A browser may keep a page that is left in its back/forward cache: its scripts
 * stop where they are, and nothing tells its IndexedDB transactions. One that
 * still needs an answer handled in JavaScript never ends, and its locks stay:
 * Safari then left the next page of the site waiting for its first read, on
 * the loading screen, for as long as the old page was kept.
 *
 * So the page ends its own transactions when it is kept (`pagehide` with
 * `persisted`), holds back the ones asked for after that (the page turns hidden
 * after `pagehide`, and turning hidden is when caches are flushed), and runs
 * each again, whole, when the page is shown again. For a page that never comes
 * back this is what a reload does to a transaction in flight: nothing of it was
 * committed, nothing of it is half there.
 */

/** When the page is put into the back/forward cache, and when it is taken out. */
export interface PageLifecycle {
  subscribe(listener: { readonly kept: () => void; readonly shown: () => void }): void
}

interface AbortableTransaction {
  abort(): void
}

/** One run of a transaction body. Every transaction the body needs is opened through it. */
export interface TransactionAttempt {
  begin<T extends AbortableTransaction>(open: () => T): T
}

/** Where pages are never kept (native, tests): the body runs once, unwatched. */
const UNWATCHED: TransactionAttempt = { begin: (open) => open() }

class PageKeptError extends Error {
  override readonly name = 'PageKeptError'
  constructor() {
    super('the page is in the back/forward cache')
  }
}

export class PageTransactions {
  private readonly running = new Set<{ transactions: AbortableTransaction[]; ended: boolean }>()
  /** Set while the page is kept; resolves when it is shown again. */
  private away: { readonly over: Promise<void>; readonly end: () => void } | undefined

  constructor(lifecycle: PageLifecycle) {
    lifecycle.subscribe({ kept: () => this.kept(), shown: () => this.shown() })
  }

  /**
   * Run `body` to its end. When the page is kept before that, its transactions are
   * aborted and the whole body runs again once the page is shown. The body must
   * therefore change nothing outside its transactions before they are over.
   */
  async run<T>(body: (attempt: TransactionAttempt) => Promise<T>): Promise<T> {
    for (;;) {
      while (this.away !== undefined) await this.away.over
      const state = { transactions: [] as AbortableTransaction[], ended: false }
      this.running.add(state)
      try {
        return await body({
          begin: (open) => {
            if (this.away !== undefined) {
              state.ended = true
              throw new PageKeptError()
            }
            const transaction = open()
            state.transactions.push(transaction)
            return transaction
          },
        })
      } catch (error) {
        if (!state.ended) throw error
      } finally {
        this.running.delete(state)
      }
    }
  }

  private kept(): void {
    if (this.away !== undefined) return
    let end = (): void => {}
    const over = new Promise<void>((resolve) => {
      end = resolve
    })
    this.away = { over, end }
    for (const state of this.running)
      for (const transaction of state.transactions)
        try {
          transaction.abort()
          state.ended = true
        } catch {
          // Already over or committing: it holds no lock that waits on this page.
        }
  }

  private shown(): void {
    const away = this.away
    this.away = undefined
    away?.end()
  }
}

/** Run `body` under `pages`, or plainly where there is none. */
export function runTransaction<T>(
  pages: PageTransactions | undefined,
  body: (attempt: TransactionAttempt) => Promise<T>,
): Promise<T> {
  return pages === undefined ? body(UNWATCHED) : pages.run(body)
}

interface PageWindow {
  addEventListener(
    type: 'pagehide' | 'pageshow',
    listener: (event: { readonly persisted?: boolean }) => void,
  ): void
}

let ofThisPage: PageTransactions | undefined

/** The page's one guard: every database this page opens shares it. Undefined without a window. */
export function browserPageTransactions(): PageTransactions | undefined {
  const page = (globalThis as { window?: PageWindow }).window
  if (typeof page?.addEventListener !== 'function') return undefined
  ofThisPage ??= new PageTransactions(windowLifecycle(page))
  return ofThisPage
}

export function windowLifecycle(page: PageWindow): PageLifecycle {
  return {
    subscribe({ kept, shown }) {
      // Not persisted: the page is destroyed, and the browser ends its transactions.
      page.addEventListener('pagehide', (event) => {
        if (event.persisted === true) kept()
      })
      page.addEventListener('pageshow', shown)
    },
  }
}
