import { Menu as MenuPrimitive } from '@base-ui/react/menu'
import { sessionInterfaceHelp } from '@podium/client-core/values'
import { Check, ChevronDown, MessageSquareText, SquareTerminal } from 'lucide-react'
import type { JSX } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { HelpButton } from '@/lib/ControlHelp'
import { MENU_HEADER, MENU_HEADER_REF } from '@/lib/menu-surface'
import { cn } from '@/lib/utils'
import { type ChatBlocked, type RunMode, runModeCopy } from './run-mode'

const ICON = { chat: MessageSquareText, cli: SquareTerminal } as const

/**
 * THE RUN CHIP (POD-7516). `Chat ⌄` or `CLI ⌄` beside the harness phrase. The
 * menu explains each way in one sentence, because the difference is not
 * guessable from two words, and marks Chat as the recommended way.
 */
export function RunModeMenu({
  mode,
  harness,
  machine,
  chatBlocked,
  onSelect,
  className,
}: {
  mode: RunMode
  harness: string
  machine: string | undefined
  chatBlocked: ChatBlocked | undefined
  onSelect: (mode: RunMode) => void
  className?: string
}): JSX.Element {
  const copy = runModeCopy(harness, machine)
  const Icon = ICON[mode]
  const label = copy[mode].label
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        render={
          <HelpButton
            type="button"
            data-pressable
            data-testid="cold-start-run-mode"
            aria-label={`Run as: ${label}`}
            help={sessionInterfaceHelp(mode === 'cli')}
            className={cn('inline-flex items-center gap-1.5', className)}
          >
            <Icon size={13} className="flex-none text-text-dim" aria-hidden="true" />
            {label}
            <ChevronDown size={12} className="flex-none text-text-faint" aria-hidden="true" />
          </HelpButton>
        }
      />
      <DropdownMenuContent align="start" className="w-[340px]">
        <div className={`${MENU_HEADER} px-[5px] pt-[2px]`}>
          <span className="uppercase">{copy.heading}</span>
          {machine && <span className={`${MENU_HEADER_REF} normal-case`}>{machine}</span>}
        </div>
        <DropdownMenuRadioGroup value={mode} onValueChange={(value) => onSelect(value as RunMode)}>
          <RunModeRow
            value="chat"
            title={copy.chat.label}
            badge={copy.chat.badge}
            description={chatBlocked ? copy.chat.blocked[chatBlocked] : copy.chat.description}
            disabled={chatBlocked !== undefined}
          />
          <RunModeRow value="cli" title={copy.cli.label} description={copy.cli.description} />
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function RunModeRow({
  value,
  title,
  badge,
  description,
  disabled = false,
}: {
  value: RunMode
  title: string
  badge?: string
  description: string
  disabled?: boolean
}): JSX.Element {
  const Icon = ICON[value]
  return (
    <MenuPrimitive.RadioItem
      value={value}
      disabled={disabled}
      // Radio rows keep their menu open by default; a pick here is the whole job.
      closeOnClick
      data-pressable
      data-testid={`cold-start-run-mode-${value}`}
      className={cn(
        'group/run flex w-full cursor-pointer items-start gap-2.5 rounded-md px-2 py-2 text-left outline-none select-none',
        'hover:bg-hairline-soft focus:bg-hairline-soft data-checked:bg-primary/12',
        'data-disabled:cursor-not-allowed data-disabled:hover:bg-transparent',
      )}
    >
      <Icon
        size={15}
        className="mt-px flex-none text-text-dim group-data-checked/run:text-text-strong group-data-disabled/run:text-text-faint"
        aria-hidden="true"
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-[12.5px] font-semibold text-text-strong group-data-disabled/run:text-text-faint">
          {title}
          {badge && (
            <span className="rounded-[4px] bg-primary/18 px-1 py-px text-[10px] font-medium text-text-strong group-data-disabled/run:bg-transparent group-data-disabled/run:text-text-faint">
              {badge}
            </span>
          )}
        </span>
        <span className="mt-0.5 block text-[11.5px] leading-[1.45] text-text-dim group-data-disabled/run:text-text-faint">
          {description}
        </span>
      </span>
      <MenuPrimitive.RadioItemIndicator className="mt-px flex-none text-text-strong">
        <Check size={14} aria-hidden="true" />
      </MenuPrimitive.RadioItemIndicator>
    </MenuPrimitive.RadioItem>
  )
}
