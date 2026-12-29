import { AUTO } from '@podium/client-core/agent-models'
import { requireHere } from '@podium/client-graph/lookup'
import { sandboxes } from '@podium/client-graph/sandbox-view'
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Text, View } from 'react-native'
import { Composer } from '../src/components/Composer'
import { FormSheetHeader } from '../src/components/compose/FormSheetHeader'
import { LaunchConfigurationFields } from '../src/components/LaunchConfigurationFields'
import { SandboxChip, sandboxComposerPlaceholder } from '../src/components/SandboxChip'
import {
  type LaunchConfiguration,
  type LaunchPlan,
  launchPlanCanSubmit,
} from '../src/lib/launch-configuration'
import { color, font, gutter, sans, space } from '../src/theme/theme'
import { sandboxFixture } from './cloud-fixture'

function Start({ scene }: { scene: string }) {
  const [value, set] = useState<LaunchConfiguration>({
    agentKind: 'codex',
    machineId: '',
    modelPick: AUTO,
    effort: AUTO,
  })
  const [plan, setPlan] = useState<LaunchPlan | null>(null)
  return (
    <View style={{ backgroundColor: color.groupedBg, flex: 1, paddingTop: 24 }}>
      <FormSheetHeader
        title="Start agent"
        confirmLabel="Start"
        canConfirm={launchPlanCanSubmit(plan)}
        onCancel={() => {}}
        onConfirm={() => {}}
      />
      <View style={{ paddingHorizontal: gutter, paddingTop: 8 }}>
        <LaunchConfigurationFields
          header={scene === 'child' ? 'POD-43 · Test the PDF layout' : 'POD-42 · Export invoices'}
          repoPath="/project"
          issue={
            {
              cloudPlace: { size: 'medium' },
              parentId: scene === 'child' ? 'parent' : undefined,
            } as never
          }
          adding={scene === 'helper'}
          value={value}
          onChange={set}
          onPlan={setPlan}
        />
      </View>
    </View>
  )
}

function Conversation({ scene }: { scene: string }) {
  const [pool] = useState(() => sandboxFixture(scene))
  const box = sandboxes(pool).task(requireHere(pool.model('issue', 'parent'))).primary
  const session = requireHere(pool.model('session', 'agent'))
  if (!box) throw new Error('Missing fixture sandbox')
  return (
    <View style={{ backgroundColor: color.bg, flex: 1, paddingVertical: 32 }}>
      <View style={{ paddingHorizontal: gutter, gap: space.xs }}>
        <Text style={{ ...sans(600), fontSize: font.body, color: color.text }}>
          Export invoices
        </Text>
        <Text style={{ ...sans(400), fontSize: font.small, color: color.textDim }}>
          POD-42 · Codex
        </Text>
        <SandboxChip
          box={box}
          session={session}
          power={async (action) => {
            document.documentElement.dataset.action = action
          }}
          preview={async () => ({
            tasks: ['Export invoices'],
            agents: ['Add the export action'],
            work:
              scene === 'unreachable'
                ? []
                : ['invoice-export: 2 commits not pushed, 1 file not committed'],
            saved: false,
            current: scene !== 'unreachable',
          })}
          signIn={async () => {}}
          move={async () => {}}
          machines={() => []}
        />
      </View>
      <View style={{ flex: 1, justifyContent: 'flex-end', padding: gutter, gap: space.lg }}>
        <Text
          style={{
            ...sans(400),
            fontSize: font.body,
            color: color.text,
            backgroundColor: color.surface,
            borderRadius: 14,
            padding: 14,
            alignSelf: 'flex-end',
          }}
        >
          Add a PDF export to the invoices page.
        </Text>
        {session.status === 'live' && (
          <Text style={{ ...sans(400), fontSize: font.body, color: color.body }}>
            The export action is in place. I’ll check how the totals line up on a second page.
          </Text>
        )}
      </View>
      <Composer
        placeholder={sandboxComposerPlaceholder(
          box.state === 'Deleted' ? 'deleted' : session.cloudSleepState,
          'Message the agent…',
        )}
        onSend={async () => {}}
      />
    </View>
  )
}

const root = document.getElementById('root')
if (!root) throw new Error('Missing harness root')
const app = createRoot(root)
function show() {
  const scene = location.hash.slice(1) || 'running'
  app.render(
    <View key={scene} testID={`cloud-scene-${scene}`} style={{ height: window.innerHeight }}>
      {['start', 'child', 'helper'].includes(scene) ? (
        <Start scene={scene} />
      ) : (
        <Conversation scene={scene} />
      )}
    </View>,
  )
}
show()
window.addEventListener('hashchange', show)
