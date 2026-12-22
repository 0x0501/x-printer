import { Check } from "lucide-react"
import { DropdownMenu as Menu } from "radix-ui"
import type { ComponentProps } from "react"
import { cn } from "@/lib/utils"
import { ScrollArea } from "@/components/ui/scroll-area"

export const DropdownMenu = Menu.Root
export const DropdownMenuTrigger = Menu.Trigger
export const DropdownMenuGroup = Menu.Group
export const DropdownMenuRadioGroup = Menu.RadioGroup

const itemStyle =
  "flex min-h-(--button-target) cursor-pointer items-center gap-2 rounded-md px-2 text-[13px] outline-none select-none data-highlighted:bg-muted data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:size-4"

export function DropdownMenuContent({ className, children, ...props }: ComponentProps<typeof Menu.Content>) {
  return (
    <Menu.Portal>
      <Menu.Content
        data-slot="dropdown-menu-content"
        align="end"
        sideOffset={4}
        collisionPadding={8}
        className={cn("z-50 min-w-44 rounded-lg bg-background shadow-tile outline-none", className)}
        {...props}
      >
        <ScrollArea
          viewportProps={{ className: "max-h-(--radix-dropdown-menu-content-available-height)", tabIndex: -1 }}
          contentClassName="p-1"
        >
          {children}
        </ScrollArea>
      </Menu.Content>
    </Menu.Portal>
  )
}

export function DropdownMenuItem({
  className,
  variant = "default",
  ...props
}: ComponentProps<typeof Menu.Item> & {
  variant?: "default" | "destructive"
}) {
  return (
    <Menu.Item
      data-slot="dropdown-menu-item"
      data-variant={variant}
      className={cn(
        itemStyle,
        variant === "destructive" && "text-destructive data-highlighted:bg-destructive/10",
        className
      )}
      {...props}
    />
  )
}

export function DropdownMenuRadioItem({ className, children, ...props }: ComponentProps<typeof Menu.RadioItem>) {
  return (
    <Menu.RadioItem data-slot="dropdown-menu-radio-item" className={cn(itemStyle, className)} {...props}>
      {children}
      <Menu.ItemIndicator className="ml-auto">
        <Check />
      </Menu.ItemIndicator>
    </Menu.RadioItem>
  )
}

export function DropdownMenuSeparator() {
  return <Menu.Separator className="my-1 h-px bg-border" />
}
