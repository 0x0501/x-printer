import type { JobEvent, JobRecord, ManualProgress, Status } from "@x-printer/shared"
import { m } from "@/paraglide/messages.js"

export function reloadMessage(pass: ManualProgress) {
  return m.reload_stack({ sheets: pass.sheets, order: pass.reloadOrder === "same" ? m.first_first() : m.last_first() })
}

export function QueueNotes({ job }: { job: Status | JobRecord }) {
  const problem = job.printerProblem
  const id = "blockingJobId" in job ? job.blockingJobId : null
  const blocked = id || ("blockedByReview" in job && job.blockedByReview)
  const reload = "blockedByReload" in job && job.blockedByReload
  if (!blocked && !problem && !reload) return null
  return (
    <>
      {reload && <p>{m.blocked_reload()}</p>}
      {blocked && <p>{id ? m.blocked_job({ id }) : m.blocked_review()}</p>}
      {problem && <p>{problem === "capability" ? m.no_mode() : m[`fault_${problem}`]()}</p>}
      {job.waitMinutes > 0 && <p>{m.queue_wait({ minutes: job.waitMinutes })}</p>}
    </>
  )
}

function reasonText(reason: NonNullable<JobEvent["reason"]>) {
  switch (reason) {
    case "lease_timeout":
      return m.timeout()
    case "capability":
      return m.no_mode()
    case "paper_out":
    case "paper_jam":
    case "offline":
    case "attention":
      return m[`fault_${reason}`]()
    default:
      return m[`diagnostic_${reason}`]()
  }
}

export function JobActivity({ events }: { events: JobEvent[] }) {
  return (
    <details className="border-t pt-3 text-[13px]">
      <summary className="cursor-pointer font-medium">{m.activity_title()}</summary>
      <ol className="mt-3 grid gap-3">
        {events.map((event, index) => (
          <li key={index} className="border-l-2 pl-3">
            <div className="flex flex-wrap items-baseline justify-between gap-x-2">
              <span className="font-medium">{m[event.state]()}</span>
              <time dateTime={event.at} className="text-xs text-muted-foreground tabular-nums">
                {new Date(event.at).toLocaleString("en", { dateStyle: "medium", timeStyle: "medium" })}
              </time>
            </div>
            <div className="text-muted-foreground">
              {m[`source_${event.source}`]()}
              {event.attempt > 0 && ` · ${m.event_attempt({ attempt: event.attempt })}`}
            </div>
            {event.reason && <p>{reasonText(event.reason)}</p>}
          </li>
        ))}
      </ol>
    </details>
  )
}
