import { useQuery } from "@tanstack/react-query"
import { ChevronLeft, ChevronRight, FileSearch, History, ListChecks, ListTree, RefreshCw } from "lucide-react"
import { lazy, Suspense, useRef, useState } from "react"
import type { JobEvent, JobHistory, JobRecord } from "@x-printer/shared"
import { JobActivity, QueueNotes } from "@/components/job-activity"
import { Busy, ErrorText } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { explain, request } from "@/lib/api"
import { m } from "@/paraglide/messages.js"
import { date } from "@/features/admin/forms"
import { RowActions, type RowAction } from "@/features/admin/row-actions"

const DocumentPreview = lazy(() => import("@/document"))

export function PdfPreview({ path, name, settings }: { path: string; name: string; settings?: JobRecord["settings"] }) {
  const pdf = useQuery({
    queryKey: ["admin", "pdf", path],
    queryFn: async ({ signal }) => {
      const response = await fetch(path, { signal, cache: "no-store" })
      if (!response.ok) throw new Error("PDF unavailable")
      return new File([await response.blob()], name, { type: "application/pdf" })
    },
    gcTime: 0,
    staleTime: Infinity
  })
  if (pdf.error) return <ErrorText text={m.preview_failed()} />
  if (!pdf.data) return <Busy />
  return (
    <div className="job-preview">
      <Suspense fallback={<Busy />}>
        <DocumentPreview
          file={pdf.data}
          paper={settings?.paper ?? "A4"}
          orientation={settings?.orientation ?? "portrait"}
          margin={0}
          onReady={() => {}}
          onError={() => {}}
          action={null}
        />
      </Suspense>
    </div>
  )
}

export function JobStatus({ job }: { job: Pick<JobRecord, "state"> }) {
  const tone =
    job.state === "completed"
      ? "good"
      : job.state === "review" || job.state === "awaiting_reload"
        ? "warning"
        : job.state === "failed"
          ? "failed"
          : ""
  return <span className={`status ${tone}`}>{m[job.state]()}</span>
}

function Details({ id }: { id: string }) {
  const record = useQuery({
    queryKey: ["admin", "job", id],
    queryFn: ({ signal }) => request<JobRecord & { events: JobEvent[] }>(`admin/jobs/${id}`, { signal }),
    refetchInterval: query => (query.state.error || query.state.data?.finishedAt ? false : 5000),
    gcTime: 0
  })
  const job = record.data
  if (record.error) return <ErrorText text={explain(record.error)} />
  if (!job) return <Busy />
  const timestamp = (value: string) => new Date(value).toLocaleString("en", { dateStyle: "medium", timeStyle: "long" })
  const { client, settings } = job
  const rows = [
    [m.printer(), job.printer],
    [m.submitted(), timestamp(job.createdAt)],
    [
      job.state === "failed" || job.state === "cancelled" ? m.job_ended() : m.job_finished(),
      job.finishedAt ? timestamp(job.finishedAt) : "—"
    ],
    [
      m.settings(),
      [
        settings.paper,
        settings.color ? m.color() : m.mono(),
        job.manualDuplex
          ? `${m.managed()} · ${job.manualDuplex.side === "front" ? m.front_pass() : m.back_pass()}`
          : settings.duplex
            ? m.hardware()
            : m.single(),
        m.summary({ pages: job.pages, copies: settings.copies })
      ].join(" · ")
    ],
    [m.job_source(), client.device],
    [m.job_ip(), client.ip],
    [m.job_timezone(), client.timeZone],
    [m.job_region(), client.region],
    [m.job_locale(), client.locale],
    [m.job_mac(), client.mac ?? m.mac_unavailable()],
    [m.job_agent(), client.userAgent]
  ]
  return (
    <>
      <dl className="job-details">
        <div>
          <dt>{m.status()}</dt>
          <dd>
            <JobStatus job={job} />
            <QueueNotes job={job} />
          </dd>
        </div>
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value || m.not_recorded()}</dd>
          </div>
        ))}
      </dl>
      <JobActivity events={job.events} />
    </>
  )
}

type Inspection = { job: JobRecord; view: "details" | "pdf" }

export function JobList({ jobs, actions }: { jobs: JobRecord[]; actions?: (job: JobRecord) => RowAction[] }) {
  const [inspection, setInspection] = useState<Inspection>()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLElement | null>(null)
  const preview = inspection?.view === "pdf"
  function inspect(job: JobRecord, view: Inspection["view"]) {
    const active = document.activeElement
    const menu = active?.closest('[role="menu"]')?.getAttribute("aria-labelledby")
    trigger.current = menu ? document.getElementById(menu) : active instanceof HTMLElement ? active : null
    setInspection({ job, view })
    setOpen(true)
  }
  return (
    <>
      <div className="directory jobs">
        {!jobs.length ? (
          <div className="empty">
            {actions ? (
              <>
                <ListChecks />
                {m.empty_jobs()}
              </>
            ) : (
              <>
                <History />
                {m.history_empty()}
              </>
            )}
          </div>
        ) : (
          <table aria-label={actions ? m.queue() : m.history()}>
            <thead>
              <tr>
                <th>
                  {m.job_id()} · {m.submitted()}
                </th>
                <th>{m.printer()}</th>
                <th>{m.job_source()}</th>
                <th>
                  {m.status()}
                  {!actions && ` · ${m.job_ended()}`}
                </th>
                <th aria-label={m.job_details()} />
              </tr>
            </thead>
            <tbody>
              {jobs.map(job => (
                <tr key={job.id} className="job-row" data-job={job.id}>
                  <td>
                    <strong className="font-mono">{job.id}</strong>
                    <p>{date(job.createdAt)}</p>
                  </td>
                  <td>
                    {job.printer}
                    <p>{m.summary({ pages: job.pages, copies: job.settings.copies })}</p>
                  </td>
                  <td>
                    {job.client.device || "—"}
                    <p>{job.client.ip || "—"}</p>
                  </td>
                  <td>
                    <JobStatus job={job} />
                    <QueueNotes job={job} />
                    {job.finishedAt && <p>{date(job.finishedAt)}</p>}
                    {job.detail === "lease_timeout" && <p>{m.timeout()}</p>}
                    {job.detail === "capability" && job.printerProblem !== "capability" && <p>{m.no_mode()}</p>}
                    {job.detail === "invalid_pdf" && <p>{m.diagnostic_invalid_pdf()}</p>}
                    {job.detail === "reconciliation" && <p>{m.diagnostic_reconciliation()}</p>}
                  </td>
                  <td>
                    <RowActions
                      name={job.id}
                      actions={[
                        { label: m.job_details(), icon: ListTree, run: () => inspect(job, "details") },
                        {
                          label: job.hasFile ? m.doc_preview() : m.file_deleted(),
                          icon: FileSearch,
                          disabled: !job.hasFile,
                          run: () => inspect(job, "pdf")
                        },
                        ...(actions?.(job) ?? [])
                      ]}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          className={preview ? "sm:max-w-[min(960px,100%-32px)]" : undefined}
          onCloseAutoFocus={event => {
            if (trigger.current?.isConnected) {
              event.preventDefault()
              trigger.current.focus()
            }
            setInspection(undefined)
          }}
        >
          <DialogTitle>{preview ? m.doc_preview() : m.job_details()}</DialogTitle>
          <DialogDescription className="-mt-3 font-mono">{inspection?.job.id}</DialogDescription>
          {inspection &&
            (preview ? (
              <PdfPreview
                path={`/api/admin/jobs/${inspection.job.id}/pdf`}
                name={`${inspection.job.id}.pdf`}
                settings={inspection.job.settings}
              />
            ) : (
              <Details id={inspection.job.id} />
            ))}
        </DialogContent>
      </Dialog>
    </>
  )
}

export function PrintHistory() {
  const [cursors, setCursors] = useState<number[]>([])
  const before = cursors.at(-1)
  const history = useQuery({
    queryKey: ["admin", "history", before],
    queryFn: ({ signal }) => request<JobHistory>(`admin/jobs${before ? `?before=${before}` : ""}`, { signal }),
    refetchInterval: query => (query.state.error ? false : 5000),
    gcTime: 0
  })
  if (history.error)
    return (
      <div className="flex items-center gap-2">
        <ErrorText text={explain(history.error)} />
        <Button label={m.refresh()} variant="outline" onClick={() => void history.refetch()}>
          <RefreshCw />
        </Button>
      </div>
    )
  if (!history.data) return <Busy />
  const { jobs, next } = history.data
  return (
    <>
      <JobList jobs={jobs} />
      {(before || next) && (
        <nav className="flex items-center justify-end gap-2 text-[13px]" aria-label={m.history()}>
          <Button
            variant="outline"
            label={m.previous_page()}
            disabled={!before}
            onClick={() => setCursors(cursors.slice(0, -1))}
          >
            <ChevronLeft />
          </Button>
          {m.history_page({ page: cursors.length + 1 })}
          <Button
            variant="outline"
            label={m.next_page()}
            disabled={!next}
            onClick={() => next && setCursors([...cursors, next])}
          >
            <ChevronRight />
          </Button>
        </nav>
      )}
    </>
  )
}
