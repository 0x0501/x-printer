import { ScrollArea as Primitive } from "@base-ui/react/scroll-area"
import type { ComponentProps } from "react"
import { cn } from "@/lib/utils"

type ScrollAreaProps = ComponentProps<typeof Primitive.Root> & {
  orientation?: "vertical" | "horizontal" | "both"
  viewportProps?: ComponentProps<typeof Primitive.Viewport>
  contentClassName?: string
}

export function ScrollArea({
  className,
  children,
  orientation = "vertical",
  viewportProps,
  contentClassName,
  ...props
}: ScrollAreaProps) {
  return (
    <Primitive.Root data-slot="scroll-area" className={cn("relative min-h-0 min-w-0", className)} {...props}>
      <Primitive.Viewport
        data-slot="scroll-area-viewport"
        {...viewportProps}
        className={cn(
          "size-full rounded-[inherit] outline-none focus-visible:ring-ring/50 focus-visible:ring-inset focus-visible:ring-2",
          viewportProps?.className
        )}
        style={{
          overflowX: orientation === "vertical" ? "hidden" : "auto",
          overflowY: orientation === "horizontal" ? "hidden" : "auto",
          ...viewportProps?.style
        }}
      >
        <Primitive.Content
          data-slot="scroll-area-content"
          className={contentClassName}
          style={{ minWidth: orientation === "vertical" ? 0 : "100%" }}
        >
          {children}
        </Primitive.Content>
      </Primitive.Viewport>
      {orientation !== "horizontal" && <ScrollBar orientation="vertical" />}
      {orientation !== "vertical" && <ScrollBar orientation="horizontal" />}
      <Primitive.Corner />
    </Primitive.Root>
  )
}

function ScrollBar({ orientation }: { orientation: "vertical" | "horizontal" }) {
  return (
    <Primitive.Scrollbar
      data-slot="scroll-area-scrollbar"
      orientation={orientation}
      className={cn(
        "z-10 flex touch-none select-none p-0.5 opacity-0 data-hovering:opacity-100 data-scrolling:opacity-100 motion-safe:transition-opacity",
        orientation === "vertical" ? "w-2" : "h-2 flex-col"
      )}
    >
      <Primitive.Thumb className="relative flex-1 rounded-full bg-muted-foreground/50" />
    </Primitive.Scrollbar>
  )
}
