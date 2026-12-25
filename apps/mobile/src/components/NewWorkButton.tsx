import { usePathname, useRouter } from 'expo-router'
import { type ReactNode, useCallback } from 'react'
import { color } from '../theme/theme'
import { Icon } from './Icon'
import { Plus } from './icons'
import { HeaderButton } from './Screen'

/** Opens the New task form over the current screen, with a project picked. */
export function useOpenNewWork(repoPath?: string | null): (tappedRepoPath?: string) => void {
  const router = useRouter()
  const pathname = usePathname()
  return useCallback(
    (tappedRepoPath?: string) => {
      const project = tappedRepoPath ?? repoPath
      router.push({
        pathname: '/new-issue',
        params: {
          backTo: pathname,
          ...(project ? { repoPath: project } : {}),
        },
      })
    },
    [pathname, repoPath, router],
  )
}

/** Both entry points open the same native New Task compose sheet. */
export function NewWorkButton({
  size = 28,
  renderTrigger,
  repoPath,
}: {
  size?: 28 | 32 | 34
  renderTrigger?: (open: (tappedRepoPath?: string) => void) => ReactNode
  repoPath?: string | null
}) {
  const open = useOpenNewWork(repoPath)
  return renderTrigger ? (
    renderTrigger(open)
  ) : (
    <HeaderButton label="New work" onPress={() => open()} size={size}>
      <Icon as={Plus} size={19} color={color.text} />
    </HeaderButton>
  )
}
