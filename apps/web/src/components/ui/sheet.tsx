import { Dialog as SheetPrimitive } from "@base-ui/react/dialog"
import { createContext, useState, type ComponentProps } from "react"
import { cn } from "@/lib/utils"

export const SheetContainer = createContext<HTMLElement | null>(null)
export const Sheet = SheetPrimitive.Root
export const SheetTrigger = SheetPrimitive.Trigger
export const SheetTitle = SheetPrimitive.Title
export const SheetClose = SheetPrimitive.Close

type SheetContentProps = ComponentProps<"div"> &
  ({ side: "left"; inline?: false } | { side?: "bottom"; inline: boolean })

export function SheetContent({ side = "bottom", inline, children, className, ...props }: SheetContentProps) {
  const [host, setHost] = useState<HTMLDivElement | null>(null)
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  return (
    <div className="contents" ref={setHost}>
      <SheetPrimitive.Portal
        container={side === "bottom" ? host : undefined}
        keepMounted={side === "bottom"}
        className="contents"
      >
        <SheetPrimitive.Backdrop data-slot="sheet-overlay" className="fixed inset-0 z-40 bg-(--scrim)" />
        <SheetPrimitive.Popup
          data-slot="sheet-content"
          ref={setContainer}
          render={(attributes, state) => (
            <div
              {...attributes}
              hidden={!inline && attributes.hidden}
              role={inline ? "region" : "dialog"}
              aria-modal={state.open || undefined}
            />
          )}
          className={cn(
            "bg-background outline-none",
            !inline && "fixed z-50 shadow-modal",
            side === "left" ? "inset-y-0 left-0" : !inline && "inset-x-0 bottom-0 rounded-t-lg",
            className
          )}
          {...props}
        >
          <SheetContainer.Provider value={container}>{children}</SheetContainer.Provider>
        </SheetPrimitive.Popup>
      </SheetPrimitive.Portal>
    </div>
  )
}
