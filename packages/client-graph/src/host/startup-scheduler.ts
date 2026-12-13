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
