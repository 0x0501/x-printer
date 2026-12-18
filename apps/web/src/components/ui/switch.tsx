"use client"

import * as React from "react"
import { cn } from "@/lib/utils"
import { Switch as SwitchPrimitive } from "radix-ui"

function Switch({
  className,
  ...props
}: React.ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        "group inline-flex size-(--button-target) shrink-0 items-center justify-center rounded-md hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50",
        className
      )}
      {...props}
    >
      <span className="pointer-events-none block h-5 w-8 rounded-full bg-input p-0.5 group-data-[state=checked]:bg-primary">
        <SwitchPrimitive.Thumb
          data-slot="switch-thumb"
          className="block size-4 rounded-full bg-background shadow-xs data-[state=checked]:translate-x-3"
        />
      </span>
    </SwitchPrimitive.Root>
  )
}

export { Switch }
