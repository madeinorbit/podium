import { repoWrites } from '@podium/commands/fleet-synced'
import { asMachineId, type MachineFacts, type MachineId } from '@podium/model'
import { machinePathBasename, repoNameFromOrigin } from '@podium/model/browser'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native'
import { useTrpc } from '../../client/hooks'
import type { MobileTrpc } from '../../client/trpc'
import { color, font, gutter, leading, mono, sans, space } from '../../theme/theme'
import { BottomSheet } from '../BottomSheet'
import { InsetGroup } from '../InsetGroup'
import { PressableScale } from '../PressableScale'
import { FormSheetBar } from './FormSheetBar'
import { failureText } from './failure-text'

type FoundRepo = Awaited<
  ReturnType<MobileTrpc['discovery']['scanMachine']['mutate']>
>['repos'][number]

type Scan =
  | { state: 'looking' }
  | { state: 'failed'; message: string }
  | { state: 'found'; repos: readonly FoundRepo[] }

/**
 * Pick a repository for Podium to work in, from the phone: it asks the chosen
 * machine which repositories it holds and adds the one that is tapped. The
 * desktop's full picker (browse, clone, create) stays on the desktop.
 */
export function AddProjectSheet({
  machines,
  onAdded,
  onClose,
}: {
  /** Machines that can be searched now: online, and mine to use. */
  machines: readonly Pick<MachineFacts, 'id' | 'name'>[]
  onAdded: (path: string) => void
  onClose: () => void
}) {
  const trpc = useTrpc()
  const [machineId, setMachineId] = useState<string | undefined>(machines[0]?.id)
  const [scan, setScan] = useState<Scan>({ state: 'looking' })
  const [adding, setAdding] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const request = useRef(0)

  const look = useCallback(
    async (id: MachineId) => {
      const mine = ++request.current
      setError(null)
      setScan({ state: 'looking' })
      try {
        const answer = await trpc.discovery.scanMachine.mutate({ machineId: id, deep: true })
        if (mine !== request.current) return
        const fatal = answer.diagnostics.find((row) => row.severity === 'error')
        if (!answer.repos.length && fatal) throw new Error(fatal.message)
        setScan({ state: 'found', repos: answer.repos })
      } catch (cause) {
        if (mine === request.current) setScan({ state: 'failed', message: failureText(cause) })
      }
    },
    [trpc],
  )
  useEffect(() => {
    if (machineId) void look(asMachineId(machineId))
    return () => {
      request.current++
    }
  }, [machineId, look])

  const add = async (path: string) => {
    if (!machineId || adding) return
    setAdding(path)
    setError(null)
    try {
      await repoWrites(trpc).add.mutate({ path, machineId: asMachineId(machineId) })
      await trpc.discovery.refreshRepos.mutate()
      onAdded(path)
      onClose()
    } catch (cause) {
      setError(failureText(cause))
      setAdding(null)
    }
  }

  const machineName = machines.find((machine) => machine.id === machineId)?.name ?? 'this machine'
  return (
    <BottomSheet
      visible
      mode="detented"
      openAt="large"
      grouped
      onClose={onClose}
      testID="add-project-sheet"
      contentStyle={styles.content}
      head={<FormSheetBar title="Add a project" onCancel={onClose} />}
    >
      {machines.length > 1 ? (
        <InsetGroup header="Machine">
          {machines.map((machine) => {
            const on = machine.id === machineId
            return (
              <PressableScale
                key={machine.id}
                accessibilityRole="radio"
                aria-checked={on}
                accessibilityLabel={machine.name}
                disabled={adding !== null}
                scaleTo={1}
                onPress={() => setMachineId(machine.id)}
                style={({ pressed }) => [styles.row, pressed && styles.pressed]}
              >
                <Text style={styles.name} numberOfLines={1}>
                  {machine.name}
                </Text>
                {on ? <Text style={styles.check}>✓</Text> : null}
              </PressableScale>
            )
          })}
        </InsetGroup>
      ) : null}
      {scan.state === 'looking' ? (
        <View style={styles.message} accessibilityLiveRegion="polite">
          <ActivityIndicator color={color.textDim} />
          <Text style={styles.messageText}>Looking for repositories on {machineName}…</Text>
        </View>
      ) : scan.state === 'failed' || scan.repos.length === 0 ? (
        <View style={styles.message} accessibilityLiveRegion="polite">
          <Text style={styles.messageText}>
            {scan.state === 'failed'
              ? `Could not search ${machineName}. ${scan.message}`
              : `No Git repositories found on ${machineName}. Clone or create one there, then look again.`}
          </Text>
          <PressableScale
            accessibilityRole="button"
            onPress={() => machineId && void look(asMachineId(machineId))}
            style={({ pressed }) => [styles.again, pressed && styles.pressed]}
          >
            <Text style={styles.againText}>Look again</Text>
          </PressableScale>
        </View>
      ) : (
        <InsetGroup
          header={`Repositories on ${machineName}`}
          footer={
            error ? (
              <Text accessibilityRole="alert" style={styles.error}>
                Not added. {error}
              </Text>
            ) : undefined
          }
        >
          {scan.repos.map((repo) => {
            const added = repo.status !== 'candidate'
            const name = repoNameFromOrigin(repo.originUrl) ?? machinePathBasename(repo.path)
            return (
              <PressableScale
                key={repo.path}
                accessibilityRole="button"
                accessibilityLabel={`${added ? 'Use' : 'Add'} ${name}, ${repo.path}`}
                accessibilityState={{ busy: adding === repo.path }}
                aria-busy={adding === repo.path}
                disabled={adding !== null}
                scaleTo={1}
                onPress={() => void add(repo.path)}
                style={({ pressed }) => [styles.row, pressed && styles.pressed]}
              >
                <View style={styles.text}>
                  <Text style={styles.name} numberOfLines={1}>
                    {name}
                  </Text>
                  <Text style={styles.path} numberOfLines={2}>
                    {repo.path}
                  </Text>
                </View>
                {adding === repo.path ? (
                  <ActivityIndicator size="small" color={color.textDim} />
                ) : (
                  <Text style={styles.action}>{added ? 'Use' : 'Add'}</Text>
                )}
              </PressableScale>
            )
          })}
        </InsetGroup>
      )}
    </BottomSheet>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: gutter, paddingTop: space.sm, gap: space.xl },
  row: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
  },
  pressed: { backgroundColor: color.surfacePressed },
  text: { flex: 1, minWidth: 0, gap: 2 },
  name: { ...sans(400), flexShrink: 1, color: color.text, fontSize: font.small },
  path: {
    ...mono(400),
    color: color.textFaint,
    fontSize: font.micro,
    lineHeight: leading(font.micro),
  },
  check: { ...sans(600), marginLeft: 'auto', color: color.accentTint, fontSize: font.small },
  action: { ...sans(600), color: color.accentTint, fontSize: font.small },
  message: { alignItems: 'center', gap: space.md, paddingVertical: space.xl },
  messageText: {
    ...sans(400),
    color: color.textDim,
    fontSize: font.small,
    lineHeight: leading(font.small, 'prose'),
    textAlign: 'center',
  },
  again: { minHeight: 44, justifyContent: 'center', paddingHorizontal: space.lg },
  againText: { ...sans(600), color: color.accentTint, fontSize: font.small },
  error: {
    ...sans(400),
    color: color.dangerText,
    fontSize: font.tiny,
    lineHeight: leading(font.tiny),
    paddingHorizontal: space.md,
    paddingTop: space.sm,
  },
})
