import { createRoot } from 'react-dom/client'
import { HostedMoveNotice as Phone } from '../../mobile/src/client/HostedMoveNotice'
import { HostedMoveNotice as DesktopOrWeb } from '../src/app/hosted-move'
import type { NativeDesktopBridge } from '../src/lib/nativeDesktop'

const notice = {
  source: 'https://workspace.example',
  movedTo: 'https://cloud.example',
  workspaceId: 'ws_example',
}
const move = {
  notice,
  text: { memberId: 'member', workspaceId: notice.workspaceId, drafts: ['A draft'], queued: [] },
  erase: async () => {},
}
const desktop = {
  hostedOrigins: { api: notice.movedTo },
  confirmCloudMove: async () => false,
} as NativeDesktopBridge
const surface = location.search.slice(1)
createRoot(document.getElementById('root')!).render(
  surface === 'phone' ? (
    <Phone notice={notice} switched={false} onConfirm={async () => {}} />
  ) : (
    <DesktopOrWeb move={move} desktop={surface === 'desktop' ? desktop : undefined} />
  ),
)
