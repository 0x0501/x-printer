import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"
import { Slot, Tooltip } from "radix-ui"

const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary-hover",
        destructive:
          "bg-destructive text-white hover:bg-destructive/90 focus-visible:ring-destructive/20 dark:bg-destructive/60 dark:focus-visible:ring-destructive/40",
        outline:
          "border bg-background shadow-xs hover:bg-muted hover:text-foreground",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-secondary/80",
        ghost:
          "hover:bg-muted hover:text-foreground",
      },
      size: {
        icon: "size-9",
        "icon-sm": "size-8 max-[681px]:size-9",
        sm: "h-8 gap-1.5 px-3 has-[>svg]:px-2.5 text-[13px] font-medium whitespace-nowrap max-[681px]:h-9 max-[681px]:gap-2 max-[681px]:px-4 max-[681px]:py-2 max-[681px]:has-[>svg]:px-3",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "icon-sm",
    },
  }
)

function Hint({ label, children }: { label: string; children: React.ReactElement }) {
  return <Tooltip.Root>
    <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
    <Tooltip.Portal>
      <Tooltip.Content className="action-tip" sideOffset={8} collisionPadding={8}>{label}</Tooltip.Content>
    </Tooltip.Portal>
  </Tooltip.Root>
}

function Button({
  className,
  variant = "default",
  size,
  asChild = false,
  label,
  caption = false,
  children,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
    label: string
    caption?: boolean
  }) {
  const Comp = asChild ? Slot.Root : "button"
  const buttonSize = caption ? "sm" : size ?? "icon-sm"
  const control = (
    <Comp
      aria-label={label}
      type={asChild ? undefined : "button"}
      data-slot="button"
      data-variant={variant}
      data-size={buttonSize}
      className={cn(buttonVariants({ variant, size: buttonSize, className }))}
      {...props}
    >
      {caption ? <>{children}<span>{label}</span></> : children}
    </Comp>
  )
  if (caption || props.title || props["aria-haspopup"] === "menu") return control
  return <Hint label={label}>{control}</Hint>
}

export { Button, Hint, buttonVariants }
