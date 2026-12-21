import { Dialog as SheetPrimitive } from "@base-ui/react/dialog"
import { createContext, useState, type ComponentProps } from "react"
import { cn } from "@/lib/utils"

export const SheetContainer = createContext<HTMLElement | null>(null)
export const Sheet = SheetPrimitive.Root
export const SheetClose = SheetPrimitive.Close

export function SheetContent({ inline, children, className, ...props }: ComponentProps<"div"> & { inline: boolean }) {
  const [host, setHost] = useState<HTMLDivElement | null>(null)
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  return (
    <div className="contents" ref={setHost}>
      <SheetPrimitive.Portal container={host} keepMounted className="contents">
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
            !inline && "fixed inset-x-0 bottom-0 z-50 rounded-t-lg shadow-modal",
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
