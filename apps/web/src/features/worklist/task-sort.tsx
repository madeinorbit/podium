/** The order of the tasks inside each project (POD-9612), chosen beside the
 *  filter and kept on this device. Pinned tasks and the Closed lane keep their
 *  own orders. */
import { SIDEBAR_TASK_SORT_KEY } from '@podium/client-core/ui-state'
import { SIDEBAR_TASK_SORTS, type SidebarTaskSort } from '@podium/client-graph/worklist/sidebar'
import { ArrowUpDown } from 'lucide-react'
import type { JSX } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { usePersistedUiState } from '@/lib/use-persisted-ui-state'
import { cn } from '@/lib/utils'

const LABELS: Readonly<Record<SidebarTaskSort, string>> = {
  manual: 'My order',
  lastSent: 'My last message',
  lastActive: 'Last active',
}

const parse = (raw: string | null): SidebarTaskSort =>
  SIDEBAR_TASK_SORTS.find((sort) => sort === raw) ?? 'manual'
const serialize = (sort: SidebarTaskSort): string | null => (sort === 'manual' ? null : sort)

export function useTaskSort(): [SidebarTaskSort, (sort: SidebarTaskSort) => void] {
  return usePersistedUiState(SIDEBAR_TASK_SORT_KEY, parse, serialize)
}

export function TaskSortMenu(): JSX.Element {
  const [sort, setSort] = useTaskSort()
  const label = `Sort tasks: ${LABELS[sort]}`
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            data-pressable
            type="button"
            aria-label={label}
            title={label}
            data-testid="task-sort"
            data-sort={sort}
            className={cn(
              'flex size-[30px] flex-none items-center justify-center rounded-[7px] bg-(--work-well) hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:outline-border-strong',
              sort === 'manual' ? 'text-text-faint' : 'text-text-strong',
            )}
          />
        }
      >
        <ArrowUpDown size={13} aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <DropdownMenuRadioGroup
          value={sort}
          onValueChange={(value) => setSort(value as SidebarTaskSort)}
        >
          {SIDEBAR_TASK_SORTS.map((option) => (
            <DropdownMenuRadioItem
              key={option}
              value={option}
              closeOnClick
              data-testid={`task-sort-${option}`}
            >
              {LABELS[option]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
