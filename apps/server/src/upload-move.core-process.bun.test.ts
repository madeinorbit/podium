import { describe, expect, test } from 'bun:test'
import { expectEffectOnceAcrossProcesses } from './test-support/effect-once-processes'

for (const engine of ['sqlite', 'pg'] as const) {
  describe(`${engine}: chat uploads across processes`, () => {
    for (const race of [false, true]) {
      test(race
        ? 'a claim and a release agree on the one stored copy'
        : 'two claims join one worker move', async () => {
        const result = await expectEffectOnceAcrossProcesses(
          engine,
          race ? 'files.upload-move-race' : 'files.upload-move-two-claims',
          async (cluster) => {
            await cluster.kill(2)
            await cluster.start(2)
            expect(
              await cluster.effectOnce(0, {
                op: 'count',
                scenario: race ? 'files.upload-move-race' : 'files.upload-move-two-claims',
              }),
            ).toBe(1)
          },
          {
            // Separate machine processes (POD-8102): the trigger runs on the live registry, which
            // only a process with the `machine` role holds; hosted `api,machine` is not a
            // supported shape.
            roles: { 0: 'machine', 1: 'machine', 2: 'machine,worker' },
            sharedStateDirectory: true,
            machineAt: 2,
            backgroundWorker: { 2: 'inline' },
            env: { 1: { PODIUM_TEST_UPLOAD_RELEASE: '1' } },
          },
        )
        expect(result.counts).toEqual([1, 1])
        expect(result.triggers).toEqual(['ok', 'ok'])
        const answers = result.answers as {
          claimed?: boolean
          refused?: string
          released?: boolean
          elapsedMs: number
        }[]
        if (!race) expect(answers.map((answer) => answer.claimed)).toEqual([true, true])
        else if (answers[0]?.claimed) expect(answers[1]?.released).toBe(false)
        else
          expect(answers[0]?.refused).toBe(
            'this attachment is no longer available; attach the file again',
          )
        console.log(
          `${engine} upload move ${race ? 'race' : 'claim'} wait ms: ${answers.map((answer) => answer.elapsedMs.toFixed(1)).join(', ')}`,
        )
      }, 120_000)
    }
  })
}
