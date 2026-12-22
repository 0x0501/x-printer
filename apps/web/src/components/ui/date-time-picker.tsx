import { CalendarDays, Check, Clock3, Eraser } from "lucide-react"
import { cn } from "@/lib/utils"
import { m } from "@/paraglide/messages.js"
import { getLocale } from "@/paraglide/runtime.js"
import { Button, buttonVariants } from "@/components/ui/button"
import { Calendar } from "@/components/ui/calendar"
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

function TimeSelect({
  label,
  value,
  count,
  onChange
}: {
  label: string
  value: number
  count: number
  onChange: (next: number) => void
}) {
  return (
    <Select value={String(value)} onValueChange={next => onChange(Number(next))}>
      <SelectTrigger aria-label={label} className="w-18 px-2 tabular-nums">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {Array.from({ length: count }, (_, index) => (
          <SelectItem key={index} value={String(index)}>
            {String(index).padStart(2, "0")}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

type DateTimeProps = {
  id: string
  label: string
  onChange: (date: Date) => void
} & ({ value: Date; onClear?: never } | { value?: Date; onClear: () => void; defaultDate: Date })

export function DateTimePicker(props: DateTimeProps) {
  const { id, label, value, onChange, onClear } = props
  const date = props.onClear ? (props.value ?? props.defaultDate) : props.value
  const display =
    value?.toLocaleString(getLocale(), {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23"
    }) ?? m.forever()
  function update(day: Date, hour = date.getHours(), minute = date.getMinutes()) {
    const next = new Date(day)
    next.setHours(hour, minute, 0, 0)
    onChange(next)
  }
  return (
    <div>
      <label htmlFor={id}>{label}</label>
      <Popover modal>
        <PopoverTrigger
          id={id}
          data-slot="date-trigger"
          className={cn(
            buttonVariants({ variant: "outline" }),
            "h-(--control-height) w-full min-w-0 justify-between gap-2 border-input px-3 text-sm font-normal max-[681px]:w-full max-[681px]:h-(--control-height) dark:bg-input/30"
          )}
        >
          <span className={value ? "truncate tabular-nums" : "truncate text-muted-foreground"}>{display}</span>
          <CalendarDays className="text-muted-foreground" />
        </PopoverTrigger>
        <PopoverContent aria-label={label} className="w-72">
          <ScrollArea viewportProps={{ className: "max-h-(--radix-popover-content-available-height)", tabIndex: -1 }}>
            <Calendar
              mode="single"
              required
              autoFocus
              defaultMonth={date}
              selected={value}
              onSelect={day => update(day)}
            />
            <div className="flex items-center gap-2 border-t p-3">
              <Clock3 className="size-4 text-muted-foreground max-[681px]:hidden" />
              <TimeSelect label={m.hour()} count={24} value={date.getHours()} onChange={hour => update(date, hour)} />
              <span aria-hidden>:</span>
              <TimeSelect
                label={m.minute()}
                count={60}
                value={date.getMinutes()}
                onChange={minute => update(date, date.getHours(), minute)}
              />
              <div className="ml-auto flex">
                {onClear && value && (
                  <PopoverClose asChild>
                    <Button label={m.clear_expiry()} variant="ghost" onClick={onClear}>
                      <Eraser />
                    </Button>
                  </PopoverClose>
                )}
                <PopoverClose asChild>
                  <Button label={m.step_done()} variant="ghost">
                    <Check />
                  </Button>
                </PopoverClose>
              </div>
            </div>
          </ScrollArea>
        </PopoverContent>
      </Popover>
    </div>
  )
}
