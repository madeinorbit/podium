import { describe, expect, it, vi } from 'vitest'
import {
  type AcceptSeen,
  createTerminalInjection,
  INPUT_BOX_WAIT_MS,
  INPUT_FLUSH_POLL_MS,
  INPUT_FLUSH_POLLS,
  INPUT_HELD_CEILING_MS,
  type InputHeldNotice,
  SUBMIT_VERIFY_DELAY_MS,
  type TerminalInjectionPorts,
} from './injection.js'
import { injectionPayload } from './paste.js'

// The live failure left the pasted text in Claude's input while a turn ran.
// Model that external result: the first Enter adds a newline; a later Enter
// queues the same input. The regression must exercise deliver(), not a helper.
function retainedInput(
  phase: string,
  recover = true,
  initialDraft = '',
  kind: 'when-ready' | 'steer' = 'when-ready',
) {
  const text = 'Retained prompt\nwith a second line'
  const writes: string[] = []
  let draft = initialDraft
  let foreignWrites = 0
  let held!: () => void
  const heldProof = new Promise<void>((resolve) => {
    held = resolve
  })
  const controller = new AbortController()
  const ports: TerminalInjectionPorts & {
    readInput(): Promise<string | undefined>
    foreignWriteCount(): number
  } = {
    now: Date.now,
    running: () => true,
    live: () => true,
    phase: () => phase,
    lastOutputAtMs: () => Date.now(),
    setTimer: (callback, ms) => setTimeout(callback, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    rawFirstTurn: () => false,
    needsSubmitVerification: () => true,
    observedTurnEpoch: () => 0,
    echoAccept: {
      watch: () => ({ accepted: new Promise<AcceptSeen>(() => {}), held: heldProof, cancel() {} }),
    },
    readInput: async () => draft,
    foreignWriteCount: () => foreignWrites,
    write(bytes) {
      writes.push(bytes)
      if (bytes !== '\r') draft += bytes.slice('\x1b[200~'.length, -'\x1b[201~'.length)
      else if (writes.filter((write) => write === '\r').length === 1) draft += '\n'
      else if (recover) {
        draft = ''
        held()
      }
    },
  }
  const machine = createTerminalInjection(ports)
  const delivery = machine.deliver(text, {
    origin: 'human',
    delivery: kind,
    signal: controller.signal,
  })
  return {
    ports,
    writes,
    text,
    delivery,
    machine,
    signal: controller.signal,
    queue: held,
    draft: () => draft,
    edit: (value: string) => {
      draft = value
      foreignWrites += 1
    },
    async close() {
      controller.abort()
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS)
      await delivery
      machine.dispose()
    },
  }
}

describe('retained input submit recovery', () => {
  it.each([
    'idle',
    'working',
    'compacting',
  ])('submits the retained input once while %s, without another paste', async (phase) => {
    vi.useFakeTimers()
    const run = retainedInput(phase)
    try {
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS)
      expect(run.writes).toEqual([
        injectionPayload(run.text, { rawFirstTurn: false }).bytes,
        '\r',
        '\r',
      ])
      expect(run.draft()).toBe('')
      expect(await run.delivery).toMatchObject({
        outcome: 'accepted',
        held: 'memory',
        provenBy: 'transcript-echo',
      })
    } finally {
      await run.close()
      vi.useRealTimers()
    }
  })

  it('recovers a paste Claude collapsed into its measured input placeholder', async () => {
    vi.useFakeTimers()
    const run = retainedInput('working')
    try {
      await vi.advanceTimersByTimeAsync(100)
      run.ports.readInput = async () => '[Pasted text #1 +3 lines]'
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS)
      expect(run.writes).toEqual([
        injectionPayload(run.text, { rawFirstTurn: false }).bytes,
        '\r',
        '\r',
      ])
      expect(await run.delivery).toMatchObject({ outcome: 'accepted', held: 'memory' })
    } finally {
      await run.close()
      vi.useRealTimers()
    }
  })

  it('does not claim a placeholder without writer accounting', async () => {
    vi.useFakeTimers()
    const run = retainedInput('working')
    try {
      await vi.advanceTimersByTimeAsync(100)
      run.ports.readInput = async () => '[Pasted text #1 +3 lines]'
      delete (run.ports as Partial<typeof run.ports>).foreignWriteCount
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 2)
      expect(run.writes.filter((write) => write === '\r')).toHaveLength(1)
    } finally {
      await run.close()
      vi.useRealTimers()
    }
  })

  it('tries only one recovery Enter and keeps an unproven send unverified', async () => {
    vi.useFakeTimers()
    const run = retainedInput('working', false)
    try {
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 3)
      expect(run.writes).toEqual([
        injectionPayload(run.text, { rawFirstTurn: false }).bytes,
        '\r',
        '\r',
      ])
      await run.close()
      expect(await run.delivery).toMatchObject({ outcome: 'unverified' })
    } finally {
      await run.close()
      vi.useRealTimers()
    }
  })

  it.each([
    ['idle', ''],
    ['working', ''],
    ['working', 'An unrelated human edit'],
  ])('leaves a cleared or changed input alone (%s, %j)', async (phase, draft) => {
    vi.useFakeTimers()
    const run = retainedInput(phase)
    try {
      await vi.advanceTimersByTimeAsync(100)
      run.ports.readInput = async () => draft
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 2)
      expect(run.writes.filter((write) => write === '\r')).toHaveLength(1)
    } finally {
      await run.close()
      vi.useRealTimers()
    }
  })

  it('does not submit an input another writer edited, even when its text matches', async () => {
    vi.useFakeTimers()
    const run = retainedInput('working')
    try {
      await vi.advanceTimersByTimeAsync(100)
      run.edit(run.text)
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 2)
      expect(run.writes.filter((write) => write === '\r')).toHaveLength(1)
    } finally {
      await run.close()
      vi.useRealTimers()
    }
  })

  it('rechecks writer accounting after the asynchronous screen read', async () => {
    vi.useFakeTimers()
    const run = retainedInput('working')
    try {
      await vi.advanceTimersByTimeAsync(100)
      run.ports.readInput = async () => {
        run.edit(run.text)
        return run.text
      }
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 2)
      expect(run.writes.filter((write) => write === '\r')).toHaveLength(1)
    } finally {
      await run.close()
      vi.useRealTimers()
    }
  })

  // POD-9033: a person's draft is never typed on, nor submitted.
  it("refuses a send into input that holds somebody else's text, writing nothing", async () => {
    vi.useFakeTimers()
    const run = retainedInput('working', false, 'Existing human draft')
    try {
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 2)
      expect(run.writes).toEqual([])
      expect(await run.delivery).toMatchObject({ outcome: 'refused', refusal: { reason: 'busy' } })
      expect(run.draft()).toBe('Existing human draft')
    } finally {
      await run.close()
      vi.useRealTimers()
    }
  })

  it('never pastes a second send on top of an earlier one that did not leave the box', async () => {
    vi.useFakeTimers()
    const run = retainedInput('working', false)
    try {
      await vi.advanceTimersByTimeAsync(100)
      const second = run.machine.deliver('Next message', {
        origin: 'human',
        delivery: 'when-ready',
        signal: run.signal,
      })
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 3)
      // The box kept the first send through its Enter, so the second waits.
      expect(await second).toMatchObject({ outcome: 'refused', refusal: { reason: 'busy' } })
      expect(run.writes.filter((write) => write.startsWith('\x1b[200~'))).toHaveLength(1)
      expect(run.draft()).not.toContain('Next message')
    } finally {
      await run.close()
      vi.useRealTimers()
    }
  })

  it('recovers a send whose image paths Claude shows as placeholders in the box', async () => {
    vi.useFakeTimers()
    const run = retainedInput('working')
    try {
      await vi.advanceTimersByTimeAsync(100)
      run.ports.readInput = async () =>
        '[Image #3634] [Image #3635] Retained prompt\nwith a second line'
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS)
      expect(run.writes.filter((write) => write === '\r')).toHaveLength(2)
    } finally {
      await run.close()
      vi.useRealTimers()
    }
  })

  it('does not send a recovery CR when native queue proof arrives during the screen read', async () => {
    vi.useFakeTimers()
    const run = retainedInput('working')
    try {
      await vi.advanceTimersByTimeAsync(100)
      run.ports.readInput = async () => {
        run.queue()
        return run.text
      }
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS)
      expect(run.writes.filter((write) => write === '\r')).toHaveLength(1)
      expect(await run.delivery).toMatchObject({ outcome: 'accepted', held: 'memory' })
    } finally {
      await run.close()
      vi.useRealTimers()
    }
  })

  it('does not blindly nudge when the previously visible input box disappears', async () => {
    vi.useFakeTimers()
    const run = retainedInput('idle')
    try {
      await vi.advanceTimersByTimeAsync(100)
      run.ports.readInput = async () => undefined
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 2)
      expect(run.writes.filter((write) => write === '\r')).toHaveLength(1)
    } finally {
      await run.close()
      vi.useRealTimers()
    }
  })
})

// A steer is typed into a running turn on purpose (POD-5855). Grok's queue line
// reads "Enter to send now": an Enter into its empty box cancels the turn, so a
// steer must never get the blind ladder a when-ready send gets when nothing
// confirms it. Each case runs the when-ready control arm beside it.
function steerWorld(delivery: 'steer' | 'when-ready', options: { record?: boolean } = {}) {
  const writes: string[] = []
  let record!: (seen: AcceptSeen) => void
  const recorded = new Promise<AcceptSeen>((resolve) => {
    record = resolve
  })
  const ports: TerminalInjectionPorts = {
    now: Date.now,
    running: () => true,
    live: () => true,
    // The turn ended between the typing and the first tick: the reading a
    // blind ladder acts on.
    phase: () => 'idle',
    lastOutputAtMs: () => Date.now(),
    setTimer: (callback, ms) => setTimeout(callback, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    rawFirstTurn: () => false,
    needsSubmitVerification: () => true,
    observedTurnEpoch: () => 3,
    echoAccept: { watch: () => ({ accepted: recorded, cancel() {} }) },
    write(bytes) {
      writes.push(bytes)
      if (bytes === '\r' && options.record) record({ transcriptItem: { id: 'entry-1' } })
    },
  }
  const machine = createTerminalInjection(ports)
  const receipt = machine.deliver('a person typed this mid-turn', {
    origin: 'controller',
    delivery,
  })
  return { writes, receipt, machine }
}

describe('a steer typed into a running turn (POD-5855)', () => {
  it.each([
    ['steer', 1],
    ['when-ready', 3],
  ] as const)('a %s with no proof and no input box gets %i Enter(s)', async (delivery, enters) => {
    vi.useFakeTimers()
    const run = steerWorld(delivery)
    try {
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 4)
      expect(run.writes.filter((write) => write === '\r')).toHaveLength(enters)
      expect(await run.receipt).toMatchObject({ outcome: 'unverified', deliveredAs: delivery })
    } finally {
      run.machine.dispose()
      vi.useRealTimers()
    }
  })

  it.each([
    ['steer', 3],
    ['when-ready', 4],
  ] as const)('a recorded %s after a turn names turn %i', async (delivery, turnEpoch) => {
    vi.useFakeTimers()
    const run = steerWorld('when-ready', { record: true })
    try {
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS)
      expect(await run.receipt).toMatchObject({ outcome: 'accepted', turnEpoch: 3 })
      const next = run.machine.deliver('and this too', { origin: 'controller', delivery })
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS)
      // A steer joins the turn it was typed into; only a new turn advances it.
      expect(await next).toMatchObject({ outcome: 'accepted', deliveredAs: delivery, turnEpoch })
    } finally {
      run.machine.dispose()
      vi.useRealTimers()
    }
  })

  it('still submits a steer Claude left in its input box, once', async () => {
    vi.useFakeTimers()
    const run = retainedInput('working', true, '', 'steer')
    try {
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS)
      expect(run.writes.filter((write) => write === '\r')).toHaveLength(2)
      expect(await run.delivery).toMatchObject({ outcome: 'accepted', held: 'memory' })
    } finally {
      await run.close()
      vi.useRealTimers()
    }
  })
})

/**
 * THE BOX BEFORE A SEND (POD-9033). Live, 2026-12-14: Claude kept an operator
 * send with three images in its box for four minutes after its Enter, and the
 * next send's Enter submitted both as one prompt. 2026-12-10: three queued
 * sends came back to the box with the Up key (`popAll`). The fake shows a
 * paste the way Claude's box does: each image path as `[Image #N]` in front.
 */
function boxWorld(
  options: { swallowFirstEnter?: boolean; held?: boolean; recorded?: boolean; phase?: string } = {},
) {
  const writes: string[] = []
  const notices: InputHeldNotice[] = []
  const submitted: string[] = []
  let draft = ''
  let image = 0
  let swallow = options.swallowFirstEnter ?? false
  const ports: TerminalInjectionPorts & { readInput(): Promise<string | undefined> } = {
    now: Date.now,
    running: () => true,
    live: () => true,
    phase: () => options.phase ?? 'idle',
    lastOutputAtMs: () => Date.now(),
    setTimer: (callback, ms) => setTimeout(callback, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    rawFirstTurn: () => false,
    needsSubmitVerification: () => false,
    observedTurnEpoch: () => 0,
    echoAccept: {
      watch: () => ({
        accepted: options.recorded
          ? Promise.resolve<AcceptSeen>({})
          : new Promise<AcceptSeen>(() => {}),
        ...(options.held ? { held: Promise.resolve() } : {}),
        cancel() {},
      }),
    },
    readInput: async () => draft,
    inputHeld: (notice) => notices.push(notice),
    foreignWriteCount: () => 0,
    write(bytes) {
      writes.push(bytes)
      if (bytes === '\x1b') return
      if (/^\x15+$/.test(bytes)) {
        draft = draft
          .split('\n')
          .slice(0, -bytes.length / 2)
          .join('\n')
        return
      }
      if (bytes === '\r') {
        if (swallow) {
          swallow = false
          return
        }
        if (draft !== '') submitted.push(draft)
        draft = ''
        return
      }
      const pasted = bytes.slice('\x1b[200~'.length, -'\x1b[201~'.length)
      const lines = pasted.split('\n')
      const paths = lines.filter((line) => line.startsWith('/') && line.endsWith('.png'))
      const rest = lines.filter((line) => !paths.includes(line) && line !== '').join('\n')
      draft += paths.map(() => `[Image #${++image}] `).join('') + rest
    },
  }
  const machine = createTerminalInjection(ports)
  const late = { onLateProof: () => {}, onUnrecorded: () => {} }
  const send = (text: string, turnId?: string) =>
    machine.deliver(text, {
      origin: 'human',
      delivery: 'when-ready',
      ...late,
      ...(turnId ? { turnId } : {}),
    })
  return {
    ports,
    writes,
    notices,
    submitted,
    machine,
    send,
    pullBack: (text: string) => {
      draft = text
    },
    draft: () => draft,
  }
}

describe('a prompt Claude puts back into its box after a stop (POD-9618)', () => {
  it('a recorded prompt: taken out, never submitted, and the next message goes in alone', async () => {
    vi.useFakeTimers()
    const run = boxWorld({ recorded: true })
    try {
      const first = run.send('stop this\nat once')
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS)
      expect(await first).toMatchObject({ outcome: 'accepted' })
      run.machine.interrupt()
      run.pullBack('stop this\nat once')
      run.submitted.length = 0
      const next = run.send('the next message')
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 2)
      expect(await next).toMatchObject({ outcome: 'accepted' })
      expect(run.submitted).toEqual(['the next message'])
    } finally {
      run.machine.dispose()
      vi.useRealTimers()
    }
  })

  it('a prompt not recorded yet: its row ends as never run, although the phase still says working', async () => {
    vi.useFakeTimers()
    const run = boxWorld({ phase: 'working' })
    try {
      const onUnrecorded = vi.fn()
      const first = run.machine.deliver('stop this', {
        origin: 'human',
        delivery: 'steer',
        onLateProof: () => {},
        onUnrecorded,
      })
      await vi.advanceTimersByTimeAsync(300)
      run.machine.interrupt()
      run.pullBack('stop this')
      run.submitted.length = 0
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 2)
      expect(await first).toMatchObject({ outcome: 'unverified' })
      expect(onUnrecorded).toHaveBeenCalledWith(expect.any(String), 'not-recorded')
      expect(run.draft()).toBe('')
      expect(run.submitted).toEqual([])
    } finally {
      run.machine.dispose()
      vi.useRealTimers()
    }
  })

  it("somebody's own draft after a stop is left alone", async () => {
    vi.useFakeTimers()
    const run = boxWorld({ recorded: true })
    try {
      const first = run.send('stop this')
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS)
      await first
      run.machine.interrupt()
      run.pullBack('stop this and look at that')
      expect(await run.send('mail')).toMatchObject({ refusal: { reason: 'busy' } })
      expect(run.draft()).toBe('stop this and look at that')
    } finally {
      run.machine.dispose()
      vi.useRealTimers()
    }
  })
})

describe('the input box before a send (POD-9033)', () => {
  it('submits an earlier send whose Enter was swallowed before typing the next', async () => {
    vi.useFakeTimers()
    const run = boxWorld({ swallowFirstEnter: true })
    try {
      const first =
        '/home/u/.podium/uploads/a/1.png\n/home/u/.podium/uploads/a/2.png\nAlso these.\n\n1. one\n2. two'
      const firstReceipt = run.send(first)
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 4)
      expect(await firstReceipt).toMatchObject({ outcome: 'unverified' })
      expect(run.draft()).toBe('[Image #1] [Image #2] Also these.\n1. one\n2. two')
      const second = run.send('fix 8804 next')
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 4)
      await second
      // Two prompts, one each, in order: never the two in one.
      expect(run.submitted).toEqual([
        '[Image #1] [Image #2] Also these.\n1. one\n2. two',
        'fix 8804 next',
      ])
    } finally {
      run.machine.dispose()
      vi.useRealTimers()
    }
  })

  it('submits queued sends Claude pulled back into the box (popAll) before the next', async () => {
    vi.useFakeTimers()
    const run = boxWorld({ held: true })
    try {
      for (const text of ['Yes delete both', 'Delete both', 'Delete both!!']) {
        const receipt = run.send(text)
        await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS)
        expect(await receipt).toMatchObject({ outcome: 'accepted', held: 'memory' })
      }
      run.submitted.length = 0
      run.pullBack('Yes delete both\nDelete both\nDelete both!!')
      const next = run.send('and the tmp folders')
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 2)
      await next
      expect(run.submitted).toEqual([
        'Yes delete both\nDelete both\nDelete both!!',
        'and the tmp folders',
      ])
    } finally {
      run.machine.dispose()
      vi.useRealTimers()
    }
  })

  it('refuses, and writes nothing, when the box does not empty after its Enter', async () => {
    vi.useFakeTimers()
    const run = boxWorld({ swallowFirstEnter: true })
    try {
      const first = run.send('stuck text')
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 4)
      await first
      run.ports.write = (bytes) => {
        run.writes.push(bytes)
      }
      const before = run.writes.length
      const second = run.send('next')
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 4)
      expect(await second).toMatchObject({ outcome: 'refused', refusal: { reason: 'busy' } })
      expect(run.writes.slice(before)).toEqual(['\r'])
    } finally {
      run.machine.dispose()
      vi.useRealTimers()
    }
  })

  it("waits on somebody's draft, then gives the row up as never typed, saying so once", async () => {
    vi.useFakeTimers()
    const run = boxWorld()
    try {
      run.pullBack('half typed')
      expect(await run.send('mail', 'row-1')).toMatchObject({
        outcome: 'refused',
        refusal: { reason: 'busy' },
      })
      await vi.advanceTimersByTimeAsync(INPUT_HELD_CEILING_MS / 2)
      expect(await run.send('mail', 'row-1')).toMatchObject({ refusal: { reason: 'busy' } })
      expect(run.notices).toEqual([
        { kind: 'waiting', turnId: 'row-1', draftLength: 10, ours: false, waitedMs: 0 },
      ])
      await vi.advanceTimersByTimeAsync(INPUT_HELD_CEILING_MS / 2)
      expect(await run.send('mail', 'row-1')).toEqual({
        outcome: 'refused',
        refusal: {
          reason: 'input_held',
          cause: 'not-accepting-input',
          detail: "the agent's input box holds text somebody typed there",
        },
      })
      expect(run.notices.at(-1)).toMatchObject({ kind: 'gave-up', ours: false })
      // Handed over again later: a new try that waits out its own ceiling.
      expect(await run.send('mail', 'row-1')).toMatchObject({ refusal: { reason: 'busy' } })
      expect(run.writes).toEqual([])
      expect(run.draft()).toBe('half typed')
    } finally {
      run.machine.dispose()
      vi.useRealTimers()
    }
  })

  it('restarts the wait while the draft keeps changing: somebody is typing', async () => {
    vi.useFakeTimers()
    const run = boxWorld()
    try {
      run.pullBack('h')
      await run.send('mail', 'row-1')
      await vi.advanceTimersByTimeAsync(INPUT_HELD_CEILING_MS - 1_000)
      run.pullBack('he')
      expect(await run.send('mail', 'row-1')).toMatchObject({ refusal: { reason: 'busy' } })
      await vi.advanceTimersByTimeAsync(INPUT_HELD_CEILING_MS - 1_000)
      expect(await run.send('mail', 'row-1')).toMatchObject({ refusal: { reason: 'busy' } })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(await run.send('mail', 'row-1')).toMatchObject({ refusal: { reason: 'input_held' } })
    } finally {
      run.machine.dispose()
      vi.useRealTimers()
    }
  })

  it('gives a row up on its own earlier text that will not submit, naming that', async () => {
    vi.useFakeTimers()
    const run = boxWorld({ swallowFirstEnter: true })
    try {
      const first = run.send('stuck text')
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 4)
      await first
      run.ports.write = (bytes) => {
        run.writes.push(bytes)
      }
      const tries: Promise<unknown>[] = []
      const tryOnce = async () => {
        const receipt = run.send('next', 'row-2')
        tries.push(receipt)
        await vi.advanceTimersByTimeAsync(INPUT_FLUSH_POLL_MS * INPUT_FLUSH_POLLS)
        return await receipt
      }
      expect(await tryOnce()).toMatchObject({ refusal: { reason: 'busy' } })
      await vi.advanceTimersByTimeAsync(INPUT_HELD_CEILING_MS)
      expect(await tryOnce()).toMatchObject({
        refusal: {
          reason: 'input_held',
          cause: 'not-accepting-input',
          detail: "the agent's input box holds earlier text that would not submit",
        },
      })
      expect(run.notices.map((notice) => [notice.kind, notice.ours])).toEqual([
        ['waiting', true],
        ['gave-up', true],
      ])
    } finally {
      run.machine.dispose()
      vi.useRealTimers()
    }
  })

  it('tells its own unsubmitted sends in the box from anything else there', async () => {
    vi.useFakeTimers()
    const run = boxWorld({ swallowFirstEnter: true })
    try {
      expect(await run.machine.holdsUnsentSend()).toBe(false)
      const first = run.send('stuck text')
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 4)
      await first
      expect(run.draft()).toBe('stuck text')
      expect(await run.machine.holdsUnsentSend()).toBe(true)
      run.pullBack('somebody else typed this')
      expect(await run.machine.holdsUnsentSend()).toBe(false)
      run.pullBack('')
      expect(await run.machine.holdsUnsentSend()).toBe(false)
    } finally {
      run.machine.dispose()
      vi.useRealTimers()
    }
  })
})

// The first message to a woken session went into the question Claude had open,
// and its Enter picked that question's first row (POD-9245).
describe('a dialog in place of the input box', () => {
  function dialogWorld(open: boolean) {
    let dialog = open
    const writes: string[] = []
    const notices: InputHeldNotice[] = []
    let record!: (seen: AcceptSeen) => void
    const recorded = new Promise<AcceptSeen>((resolve) => {
      record = resolve
    })
    const machine = createTerminalInjection({
      now: Date.now,
      running: () => true,
      live: () => true,
      phase: () => 'idle',
      lastOutputAtMs: () => Date.now(),
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      rawFirstTurn: () => false,
      needsSubmitVerification: () => true,
      observedTurnEpoch: () => 0,
      readInput: async () => (dialog ? undefined : ''),
      dialogOpen: async () => dialog,
      inputHeld: (notice) => notices.push(notice),
      echoAccept: { watch: () => ({ accepted: recorded, cancel() {} }) },
      write(bytes) {
        writes.push(bytes)
        if (bytes === '\r' && !dialog) record({ transcriptItem: { id: 'entry-1' } })
      },
    })
    const send = () =>
      machine.deliver('Which trial?', { origin: 'human', delivery: 'when-ready', turnId: 'msg_1' })
    return { machine, writes, notices, send, set: (value: boolean) => (dialog = value) }
  }

  it('types nothing, then delivers once the dialog is answered', async () => {
    vi.useFakeTimers()
    const world = dialogWorld(true)
    try {
      expect(await world.send()).toMatchObject({ outcome: 'refused', refusal: { reason: 'busy' } })
      expect(world.writes).toEqual([])
      expect(world.notices).toEqual([expect.objectContaining({ kind: 'waiting', dialog: true })])

      world.set(false)
      const delivery = world.send()
      await vi.advanceTimersByTimeAsync(200)
      expect(await delivery).toMatchObject({ outcome: 'accepted' })
      expect(world.writes).toEqual([
        injectionPayload('Which trial?', { rawFirstTurn: false }).bytes,
        '\r',
      ])
    } finally {
      world.machine.dispose()
      vi.useRealTimers()
    }
  })

  it('gives the row back untyped when the dialog stays open', async () => {
    vi.useFakeTimers()
    const world = dialogWorld(true)
    try {
      await world.send()
      await vi.advanceTimersByTimeAsync(INPUT_HELD_CEILING_MS)
      expect(await world.send()).toMatchObject({
        outcome: 'refused',
        refusal: { reason: 'input_held', cause: 'not-accepting-input' },
      })
      expect(world.writes).toEqual([])
    } finally {
      world.machine.dispose()
      vi.useRealTimers()
    }
  })

  it('sends no further Enter into a dialog that opens after the typing', async () => {
    vi.useFakeTimers()
    const world = dialogWorld(false)
    try {
      const delivery = world.send()
      await vi.advanceTimersByTimeAsync(50)
      world.set(true)
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 4)
      expect(await delivery).toMatchObject({ outcome: 'unverified' })
      expect(world.writes.filter((write) => write === '\r')).toEqual([])
    } finally {
      world.machine.dispose()
      vi.useRealTimers()
    }
  })
})

// A woken session's first message was typed while Claude was still loading.
// Claude kept it and drew it in its box with the Enter as a line break, unsent.
describe('a program that has not drawn its input box yet', () => {
  function startingWorld() {
    const writes: string[] = []
    const startedAt = Date.now()
    let drawn = false
    let dialog = false
    let early = ''
    let record!: (seen: AcceptSeen) => void
    const recorded = new Promise<AcceptSeen>((resolve) => {
      record = resolve
    })
    const machine = createTerminalInjection({
      now: Date.now,
      running: () => true,
      live: () => true,
      phase: () => 'idle',
      lastOutputAtMs: () => startedAt,
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      rawFirstTurn: () => false,
      needsSubmitVerification: () => true,
      observedTurnEpoch: () => 0,
      foreignWriteCount: () => 0,
      readInput: async () => (drawn ? early : undefined),
      dialogOpen: async () => dialog,
      inputBoxPending: () => Date.now() - startedAt < INPUT_BOX_WAIT_MS,
      echoAccept: { watch: () => ({ accepted: recorded, cancel() {} }) },
      write(bytes) {
        writes.push(bytes)
        if (!drawn) early += bytes === '\r' ? '\n' : bytes.replace(/\x1b\[20[01]~/gu, '')
        else if (bytes === '\r') record({ transcriptItem: { id: 'entry-1' } })
      },
    })
    const send = (signal?: AbortSignal) =>
      machine.deliver('Go on', {
        origin: 'human',
        delivery: 'when-ready',
        turnId: 'msg_1',
        ...(signal ? { signal } : {}),
      })
    return {
      machine,
      writes,
      send,
      draw: () => (drawn = true),
      ask: () => (dialog = true),
    }
  }

  it('types only once the box is up, and the message is sent', async () => {
    vi.useFakeTimers()
    const world = startingWorld()
    try {
      const delivery = world.send()
      await vi.advanceTimersByTimeAsync(9_000)
      expect(world.writes).toEqual([])
      world.draw()
      await vi.advanceTimersByTimeAsync(500)
      expect(await delivery).toMatchObject({ outcome: 'accepted' })
      expect(world.writes).toEqual([
        injectionPayload('Go on', { rawFirstTurn: false }).bytes,
        '\r',
      ])
    } finally {
      world.machine.dispose()
      vi.useRealTimers()
    }
  })

  it('leaves the row waiting when a dialog comes up instead', async () => {
    vi.useFakeTimers()
    const world = startingWorld()
    try {
      const delivery = world.send()
      await vi.advanceTimersByTimeAsync(1_000)
      world.ask()
      await vi.advanceTimersByTimeAsync(500)
      expect(await delivery).toMatchObject({ outcome: 'refused', refusal: { reason: 'busy' } })
      expect(world.writes).toEqual([])
    } finally {
      world.machine.dispose()
      vi.useRealTimers()
    }
  })

  it('stops waiting when the send is withdrawn, writing nothing', async () => {
    vi.useFakeTimers()
    const world = startingWorld()
    try {
      const controller = new AbortController()
      const delivery = world.send(controller.signal)
      await vi.advanceTimersByTimeAsync(1_000)
      controller.abort()
      await vi.advanceTimersByTimeAsync(500)
      expect(await delivery).toMatchObject({ outcome: 'refused' })
      expect(world.writes).toEqual([])
    } finally {
      world.machine.dispose()
      vi.useRealTimers()
    }
  })

  it('types anyway when no box came within the limit', async () => {
    vi.useFakeTimers()
    const world = startingWorld()
    try {
      const delivery = world.send()
      await vi.advanceTimersByTimeAsync(INPUT_BOX_WAIT_MS - 1_000)
      expect(world.writes).toEqual([])
      await vi.advanceTimersByTimeAsync(2_000)
      expect(world.writes[0]).toBe(injectionPayload('Go on', { rawFirstTurn: false }).bytes)
      await vi.advanceTimersByTimeAsync(SUBMIT_VERIFY_DELAY_MS * 4)
      expect(await delivery).toMatchObject({ outcome: 'unverified' })
    } finally {
      world.machine.dispose()
      vi.useRealTimers()
    }
  })
})
