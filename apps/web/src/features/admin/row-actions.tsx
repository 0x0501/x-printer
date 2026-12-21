import { Ellipsis, type LucideIcon } from "lucide-react"
import { Fragment } from "react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { m } from "@/paraglide/messages.js"

export type RowAction = {
  label: string
  icon: LucideIcon
  destructive?: boolean
  disabled?: boolean
  separate?: boolean
} & ({ run: () => void } | { href: string; download?: string })

function link(action: { href: string; download?: string }) {
  return action.download
    ? { href: action.href, download: action.download }
    : { href: action.href, target: "_blank", rel: "noreferrer" }
}

export function RowActions({ actions, name }: { actions: RowAction[]; name: string }) {
  if (!actions.length) return null
  if (actions.length < 3)
    return (
      <div className="row-actions">
        {actions.map(action => {
          const props = {
            label: action.label,
            variant: "ghost" as const,
            className: action.destructive ? "text-destructive hover:text-destructive" : undefined
          }
          return "href" in action && !action.disabled ? (
            <Button key={action.label} {...props} asChild>
              <a {...link(action)}>
                <action.icon />
              </a>
            </Button>
          ) : (
            <Button
              key={action.label}
              {...props}
              disabled={action.disabled}
              onClick={"run" in action ? action.run : undefined}
            >
              <action.icon />
            </Button>
          )
        })}
      </div>
    )
  return (
    <div className="row-actions">
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" label={m.actions({ name })}>
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          onCloseAutoFocus={event => {
            if (document.querySelector('[role="dialog"][data-state="open"]')) event.preventDefault()
          }}
        >
          <DropdownMenuGroup>
            {actions.map(action => {
              const contents = (
                <>
                  <action.icon />
                  {action.label}
                </>
              )
              return (
                <Fragment key={action.label}>
                  {action.separate && <DropdownMenuSeparator />}
                  <DropdownMenuItem
                    variant={action.destructive ? "destructive" : "default"}
                    disabled={action.disabled}
                    onSelect={"run" in action ? action.run : undefined}
                    asChild={"href" in action && !action.disabled}
                  >
                    {"href" in action && !action.disabled ? <a {...link(action)}>{contents}</a> : contents}
                  </DropdownMenuItem>
                </Fragment>
              )
            })}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
