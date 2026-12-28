/** Map `items` through `fn` with at most `limit` calls in flight, results in input
 *  order. A fixed pool of workers pulls from a shared cursor — no batch barriers,
 *  and never more than `limit` pending promises regardless of input size. */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}
