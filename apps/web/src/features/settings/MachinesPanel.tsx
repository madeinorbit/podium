import { useUi } from '@podium/client-core/react'
import { useServerCapabilities } from '@podium/client-core/react/server-capabilities'
import { observer } from '@podium/client-graph/react'
import { Plus } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { useMemberRoster } from '@/lib/member-roster'
import { nativeDesktopBridge } from '@/lib/nativeDesktop'
import { useAdminSections } from './admin-viewer'
import { AddMachineFlow } from './machine-add'
import { MachineDetail } from './machine-detail'
import { HostThisDeviceCard, useEnableHosting } from './machine-hosting'
import { MachineListRow } from './machine-list'
import { ActiveServerMove, ServerMoveFlow } from './machine-server-move'
import { MachinesSettings } from './machine-view'
import { useSettingsMachines } from './readers'
import { Section } from './sections/shared'
import { SettingsPageActions, useSettingsFrame } from './settings-frame'
import { useSettingsClient } from './stable-access'

/** The machine list stays mounted behind pane takeovers, preserving native hosting state. */
export const MachinesPanel = observer(function MachinesPanel() {
  const { hosted, serverTransfer } = useServerCapabilities()
  const ui = useUi()
  const machines = useSettingsMachines()
  const { trpc } = useSettingsClient()
  const { openTakeover, closeTakeover } = useSettingsFrame()
  const viewer = useAdminSections()
  const admin = viewer.status === 'ready' && viewer.sections.includes('machines')
  const canAdd = viewer.status === 'ready' && viewer.capabilities?.addMachine === true
  const view = useMemo(() => new MachinesSettings(machines, admin), [machines, admin])
  useMemberRoster(true)
  const hosting = useEnableHosting(trpc)
  const desktop = nativeDesktopBridge()
  const thisMachineId = desktop?.machineId
  const alreadyPaired = machines.some((machine) => machine.id === thisMachineId)

  useEffect(() => {
    const machine = machines.find((row) => row.id === ui.settingsMachineId)
    if (!machine) return
    openTakeover({ title: machine.name, content: <MachineDetail machineId={machine.id} /> })
    ui.openMachineSettings(null)
  }, [machines, openTakeover, ui, ui.settingsMachineId])

  // A self-hosted server's administrator may move it: to a machine or to Podium Cloud (POD-9041).
  // A hosted server is never moved from here (POD-8552).
  const canMove = admin && serverTransfer && !hosted
  const linked = new URLSearchParams(window.location.search).get('move') === 'cloud'
  const offerCloud = linked || viewer.capabilities?.hasImportGrant === true
  const openMove = useCallback(() => {
    openTakeover({
      title: 'Move this server',
      description: offerCloud
        ? 'Move the workspace to one of its machines or to Podium Cloud. Sessions keep running.'
        : 'Move the workspace to another machine. Sessions keep running.',
      content: (
        <ServerMoveFlow offerCloud={offerCloud} startInCloud={linked} onStarted={closeTakeover} />
      ),
    })
  }, [openTakeover, closeTakeover, offerCloud, linked])

  // The account page can point here without putting the grant or API address in a URL.
  const openedLink = useRef(false)
  useEffect(() => {
    if (!canMove || !linked || openedLink.current) return
    openedLink.current = true
    openMove()
    // The router preserves unknown search parameters across tabs. Consume this one
    // so a later visit to Machines does not open the move again.
    const url = new URL(window.location.href)
    url.searchParams.delete('move')
    window.history.replaceState(window.history.state, '', url)
  }, [canMove, linked, openMove])

  return (
    <>
      {(canAdd || canMove) && (
        <SettingsPageActions>
          {canMove && (
            <Button type="button" variant="outline" onClick={openMove}>
              Move server
            </Button>
          )}
          {canAdd && (
            <Button
              type="button"
              variant="outline"
              onClick={() =>
                openTakeover({
                  title: 'Add a machine',
                  description: hosted
                    ? 'Connect a computer to run agents in this workspace.'
                    : 'Install Podium on another computer and connect it here. It takes about a minute.',
                  content: <AddMachineFlow />,
                })
              }
            >
              <Plus size={14} aria-hidden="true" />
              Add machine
            </Button>
          )}
        </SettingsPageActions>
      )}
      {hosting && !alreadyPaired && <HostThisDeviceCard hosting={hosting} />}
      {hosted && canAdd && desktop?.launchMode === 'client' && !alreadyPaired && (
        <div className="mb-3 flex items-center justify-between gap-3">
          <p className="settings-prose">Run agents on this computer with Podium Cloud.</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() =>
              openTakeover({
                title: 'Add this computer',
                description: 'Connect this computer to your workspace with a one-time command.',
                content: <AddMachineFlow thisComputer />,
              })
            }
          >
            Add this computer
          </Button>
        </div>
      )}
      {serverTransfer && <ActiveServerMove canRecover={admin} />}
      <Section list>
        {view.visible.map((machine) => (
          <MachineListRow
            key={machine.id}
            view={view.row(machine)}
            isThisMachine={machine.id === thisMachineId}
            onOpen={() =>
              openTakeover({
                title: machine.name,
                content: <MachineDetail machineId={machine.id} />,
              })
            }
          />
        ))}
        {view.visible.length === 0 && (
          <div className="settings-list-note">
            <p className="settings-label">No machines yet</p>
            <p className="settings-prose mt-1">
              {canAdd
                ? 'Add a machine to run agents in this workspace.'
                : 'Ask an admin to let you run agents on one.'}
            </p>
          </div>
        )}
      </Section>
    </>
  )
})
