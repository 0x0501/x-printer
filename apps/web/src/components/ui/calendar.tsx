import { ChevronLeft, ChevronRight } from "lucide-react"
import type { ComponentProps } from "react"
import { DayPicker } from "react-day-picker"
import { zhCN, enUS } from "react-day-picker/locale"
import { cn } from "@/lib/utils"
import { getLocale } from "@/paraglide/runtime.js"
import { buttonVariants } from "@/components/ui/button"

export function Calendar({ className, classNames, ...props }: ComponentProps<typeof DayPicker>) {
  const navButton = buttonVariants({ variant: "ghost", size: "icon-sm" })
  return (
    <DayPicker
      data-slot="calendar"
      locale={getLocale() === "zh" ? zhCN : enUS}
      showOutsideDays
      className={cn("p-3 text-sm", className)}
      classNames={{
        months: "relative",
        nav: "absolute inset-x-0 top-0 flex justify-between",
        button_previous: navButton,
        button_next: navButton,
        month_caption: "mb-1 flex h-(--button-height) items-center justify-center font-medium",
        month_grid: "w-full table-fixed",
        weekday: "h-8 text-xs font-normal text-muted-foreground",
        day: "p-0 text-center",
        day_button:
          "size-full min-h-(--button-height) rounded-md tabular-nums hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring outline-none",
        today: "[&>button]:bg-accent [&>button]:font-medium",
        outside: "text-muted-foreground",
        selected: "[&>button]:bg-primary [&>button]:text-primary-foreground [&>button:hover]:bg-primary-hover",
        disabled: "opacity-50",
        ...classNames
      }}
      components={{
        Chevron: ({ orientation }) => (orientation === "left" ? <ChevronLeft /> : <ChevronRight />)
      }}
      {...props}
    />
  )
}
