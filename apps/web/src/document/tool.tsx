import type { LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"

type ToolProps = {
  icon: LucideIcon
  label: string
  onClick: () => void
  pressed?: boolean
  disabled?: boolean
}

export function Tool({ icon: Icon, label, onClick, pressed, disabled }: ToolProps) {
  return (
    <Button
      variant="ghost"
      label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onMouseDown={event => event.preventDefault()}
      onClick={onClick}
    >
      <Icon />
    </Button>
  )
}
