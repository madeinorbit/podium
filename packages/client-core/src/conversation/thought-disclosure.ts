import { action, observable } from 'mobx'

/**
 * WHICH THOUGHTS THE READER OPENED (POD-9063). A finished thought shows as one
 * quiet line ("Thought for 12s"); a tap opens its text. The choice is the
 * reader's, kept per item on the conversation so it survives the row leaving
 * the window and a switch to another chat and back. It is not synced, and a
 * reload forgets it: no row, no device preference.
 *
 * A find that lands on a thought opens it without writing here; closing the
 * find puts the line back the way the reader left it.
 */
export class ThoughtDisclosure {
  readonly opened = observable.set<string>()

  isOpen(id: string): boolean {
    return this.opened.has(id)
  }

  @action setOpen(id: string, open: boolean): void {
    if (open) this.opened.add(id)
    else this.opened.delete(id)
  }

  @action toggle(id: string): void {
    this.setOpen(id, !this.opened.has(id))
  }

  @action clear(): void {
    this.opened.clear()
  }
}
