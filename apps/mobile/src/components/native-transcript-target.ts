import type { TranscriptViewportHandle } from './TranscriptViewport.types'
import type { ActivityBounds } from './transcript-activity'

type TargetOptions = Parameters<TranscriptViewportHandle['scrollToIndex']>[0]
export type MeasureTranscriptCell = (receive: (bounds: ActivityBounds) => void) => void
interface Target {
  key: string
  options: TargetOptions
  attempts: number
}

/** FlatList can silently estimate holes below its highest measured index.
 * Estimates only bring a window into memory; the addressed native cell's
 * content-relative geometry completes Find. Never combine window measurement
 * with a scroll event offset: Fabric's shadow scroll state can lag that event.
 * Registered cells live only as long as their views. */
export class NativeTranscriptTarget {
  private readonly cells = new Map<string, MeasureTranscriptCell>()
  private pending: Target | null = null
  private timer: ReturnType<typeof setTimeout> | undefined
  private measurement = 0

  constructor(
    private readonly viewport: {
      positionOfKey(key: string): number | undefined
      readBounds: MeasureTranscriptCell
      scrollToIndex(options: TargetOptions): void
      scrollToOffset(options: { offset: number; animated: boolean }): void
    },
  ) {}

  cancel = () => {
    this.pending = null
    this.measurement++
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }

  request(key: string, options: TargetOptions): void {
    this.cancel()
    this.pending = { key, options, attempts: 0 }
    this.attempt()
  }

  register(key: string, read: MeasureTranscriptCell): () => void {
    this.cells.set(key, read)
    this.cellLayout(key)
    return () => {
      if (this.cells.get(key) !== read) return
      this.cells.delete(key)
      if (this.pending?.key === key) this.measurement++
    }
  }

  cellLayout(key: string): void {
    if (this.pending?.key === key) this.measure(this.pending)
  }

  layoutChanged(): void {
    this.measurement++
    if (this.pending) this.measure(this.pending)
  }

  private attempt = () => {
    this.timer = undefined
    const target = this.pending
    if (!target) return
    target.attempts++
    this.measure(target, () => this.estimate(target))
    // Stop polling after eight attempts. A later mount/layout of this exact
    // cell can still finish the request, until reader intent cancels it.
    if (this.pending === target && target.attempts < 8) this.timer = setTimeout(this.attempt, 100)
  }

  private estimate(target: Target): void {
    if (this.pending !== target) return
    const index = this.viewport.positionOfKey(target.key)
    if (index === undefined) {
      this.cancel()
      return
    }
    this.viewport.scrollToIndex({ ...target.options, index, animated: false })
  }

  private measure(target: Target, unavailable?: () => void): void {
    const read = this.cells.get(target.key)
    if (!read) {
      unavailable?.()
      return
    }
    const generation = ++this.measurement
    const current = () =>
      this.pending === target &&
      generation === this.measurement &&
      this.cells.get(target.key) === read
    read((cell) => {
      if (!current()) return
      if (cell.width <= 0 || cell.height <= 0) {
        unavailable?.()
        return
      }
      this.viewport.readBounds((bounds) => {
        if (!current()) return
        if (bounds.width <= 0 || bounds.height <= 0) {
          unavailable?.()
          return
        }
        if (this.viewport.positionOfKey(target.key) === undefined) {
          this.cancel()
          return
        }
        const offset = Math.max(
          0,
          cell.y -
            bounds.y -
            (target.options.viewPosition ?? 0) * Math.max(0, bounds.height - cell.height),
        )
        this.cancel()
        this.viewport.scrollToOffset({ offset, animated: target.options.animated })
      })
    })
  }
}
