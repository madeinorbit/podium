/** Background tasks return control to the browser between bounded graph batches. */
export function yieldStartup(): Promise<void> {
  const scheduler = (
    globalThis as unknown as {
      scheduler?: { postTask(task: () => void, options: { priority: 'background' }): Promise<void> }
    }
  ).scheduler
  return scheduler
    ? scheduler.postTask(() => {}, { priority: 'background' })
    : new Promise((resolve) => setTimeout(resolve, 0))
}

/** Small batches stay coherent, but a cheap batch needs no browser task of
 * its own. Yield after a short work budget, then start a fresh turn's budget. */
export function createStartupYield(
  postTask: () => Promise<void> = yieldStartup,
  now: () => number = () => performance.now(),
  budgetMs = 8,
): () => Promise<void> {
  let started = now()
  return async () => {
    if (now() - started < budgetMs) return
    await postTask()
    started = now()
  }
}

/** Cancel the frame callbacks on principal teardown; a hidden tab waits for paint. */
export function afterStartupPaint(
  task: () => Promise<void>,
  failed: (error: unknown) => void,
): () => void {
  let disposed = false
  let frame: number | undefined
  const run = () => {
    void yieldStartup()
      .then(() => {
        if (!disposed) return task()
      })
      .catch((error) => {
        if (!disposed) failed(error)
      })
  }
  if (typeof requestAnimationFrame === 'function') {
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(run)
    })
  } else run()
  return () => {
    disposed = true
    if (frame !== undefined) cancelAnimationFrame(frame)
  }
}
