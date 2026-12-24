import { useQuery } from "@tanstack/react-query"
import type { Diagnostic } from "@x-printer/shared"
import { Search } from "lucide-react"
import { useState } from "react"
import { Busy, ErrorText } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { explain, request } from "@/lib/api"
import { m } from "@/paraglide/messages.js"
import { date } from "@/features/admin/forms"

export function Diagnostics() {
  const [query, setQuery] = useState("")
  const events = useQuery({
    queryKey: ["admin", "diagnostics", query],
    queryFn: ({ signal }) => request<Diagnostic[]>(`admin/diagnostics?q=${encodeURIComponent(query)}`, { signal }),
    refetchInterval: 15000,
    gcTime: 0
  })
  return (
    <>
      <form
        className="flex gap-2"
        onSubmit={event => {
          event.preventDefault()
          const filter = String(new FormData(event.currentTarget).get("query")).trim()
          if (filter === query) void events.refetch()
          else setQuery(filter)
        }}
      >
        <Input type="search" name="query" maxLength={128} aria-label={m.logs_filter()} placeholder={m.logs_filter()} />
        <Button type="submit" label={m.logs_search()}>
          <Search />
        </Button>
      </form>
      <p className="text-muted-foreground text-sm">{m.logs_hint()}</p>
      {events.error ? (
        <ErrorText text={explain(events.error)} />
      ) : !events.data ? (
        <Busy />
      ) : (
        <div className="directory diagnostics">
          {!events.data.length ? (
            <div className="empty">{m.logs_empty()}</div>
          ) : (
            <table aria-label={m.diagnostics()}>
              <thead>
                <tr>
                  <th>{m.device_name()}</th>
                  <th>{m.status()}</th>
                  <th>{m.logs_network()}</th>
                  <th>{m.logs_time()}</th>
                </tr>
              </thead>
              <tbody>
                {events.data.map((event, index) => (
                  <tr key={index}>
                    <td>
                      <strong>{event.device}</strong>
                      {event.job && <p className="font-mono">{event.job}</p>}
                    </td>
                    <td>
                      {m[`diagnostic_${event.code}`]()}
                      <p className="font-mono">
                        {event.code}
                        {event.status && ` · HTTP ${event.status}`}
                      </p>
                      {event.detail && <p dir="auto">{event.detail}</p>}
                    </td>
                    <td>
                      {event.localIp && (
                        <p>
                          {m.logs_local_ip()} <span className="font-mono">{event.localIp}</span>
                        </p>
                      )}
                      {event.ip && event.ip !== event.localIp && (
                        <p>
                          {m.logs_source_ip()} <span className="font-mono">{event.ip}</span>
                        </p>
                      )}
                      <p>
                        MAC <span className="font-mono">{event.mac ?? m.not_recorded()}</span>
                      </p>
                    </td>
                    <td>
                      {date(event.occurredAt)}
                      <p>
                        {m.logs_received()} · {date(event.receivedAt)}
                      </p>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </>
  )
}
