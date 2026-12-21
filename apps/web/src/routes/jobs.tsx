import { useQuery } from "@tanstack/react-query"
import { createFileRoute, Link } from "@tanstack/react-router"
import { ArrowRight, Check, CircleAlert, CircleCheck, Clock3, Download, History, Printer, Search } from "lucide-react"
import { useContext } from "react"
import type { Status } from "../../domain"
import { Busy, CopyButton, ErrorText } from "@/components/shared"
import { LanguageContext } from "@/components/preferences"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { explain, request } from "@/lib/api"
import { m } from "@/paraglide/messages.js"
import type { Locale } from "@/paraglide/runtime.js"

export const Route = createFileRoute("/jobs")({
  validateSearch: (search): { id?: string } => (typeof search.id === "string" ? { id: search.id } : {}),
  component: Track
})

const stages = ["queued", "leased", "printing", "completed"] as const
const icons = {
  queued: Clock3,
  leased: Download,
  printing: Printer,
  completed: CircleCheck,
  failed: CircleAlert,
  review: CircleAlert
}

function Receipt({ job, locale }: { job: Status; locale: Locale }) {
  const Icon = icons[job.state]
  const current = stages.findIndex(stage => stage === job.state)
  const note =
    job.state === "completed"
      ? m.done()
      : job.state === "failed"
        ? m.job_failed()
        : job.state === "review"
          ? m.job_review()
          : job.state === "queued"
            ? m.ahead({ count: job.ahead })
            : m.keep()
  return (
    <section className="result" data-state={job.state} role="status" aria-live="polite">
      <div className="receipt-title" key={job.state}>
        <Icon size={20} />
        <div>
          <h2>{m[job.state]()}</h2>
          <p>{note}</p>
        </div>
      </div>
      {current >= 0 && (
        <ol className="stages">
          {stages.map((stage, index) => (
            <li
              key={stage}
              className={index <= current ? "passed" : ""}
              aria-current={index === current ? "step" : undefined}
            >
              <span>{index < current || job.state === "completed" ? <Check size={12} /> : null}</span>
              {stage === "completed" ? m.step_done() : m[stage]()}
            </li>
          ))}
        </ol>
      )}
      <dl>
        <div>
          <dt>{m.job_id()}</dt>
          <dd className="receipt-id">
            <strong>{job.id}</strong>
            <CopyButton text={job.id} />
          </dd>
        </div>
        <div>
          <dt>{m.printer()}</dt>
          <dd>{job.destination}</dd>
        </div>
        <div>
          <dt>{m.settings()}</dt>
          <dd>{m.summary({ pages: job.pages, copies: job.copies })}</dd>
        </div>
        <div>
          <dt>{m.submitted()}</dt>
          <dd>{new Date(job.createdAt).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}</dd>
        </div>
      </dl>
      <div className="panel-footer">
        <Link className="continue" to="/">
          {m.another()}
          <ArrowRight size={16} />
        </Link>
      </div>
    </section>
  )
}

function Track() {
  const locale = useContext(LanguageContext)
  const { id } = Route.useSearch()
  const navigate = Route.useNavigate()
  const last = localStorage.getItem("recent")
  const valid = !!id && /^[0-9A-F]{16}$/.test(id)
  const { data, error, isFetching } = useQuery({
    queryKey: ["status", id],
    queryFn: () => request<Status>(`jobs/${encodeURIComponent(id!)}`),
    enabled: valid,
    refetchInterval: query => (["completed", "failed"].includes(query.state.data?.state ?? "") ? false : 2500)
  })
  return (
    <div className="center-page">
      <section className="entry panel">
        <form
          className="entry-form"
          onSubmit={event => {
            event.preventDefault()
            const value = String(new FormData(event.currentTarget).get("job") ?? "")
            void navigate({ search: { id: value.replace(/[\s-]/g, "").toUpperCase() } })
          }}
        >
          <h1>{m.track()}</h1>
          <div className="query">
            <Input
              key={id}
              name="job"
              required
              aria-label={m.job_id()}
              autoCapitalize="characters"
              spellCheck={false}
              placeholder={m.query_tip()}
              defaultValue={id ?? ""}
            />
            <Button type="submit" size="icon" label={m.check()}>
              <Search />
            </Button>
          </div>
          {id && !valid && <ErrorText text={m.no_job()} />}
          {error && <ErrorText text={explain(error)} />}
        </form>
        {!id && last && (
          <div className="panel-footer">
            <span>
              <History size={16} />
              {m.recent()}
            </span>
            <Link className="continue" to="/jobs" search={{ id: last }}>
              <span className="font-mono">{last}</span>
              <ArrowRight size={16} />
            </Link>
          </div>
        )}
        {isFetching && !data && <Busy />}
        {data && <Receipt job={data} locale={locale} />}
      </section>
    </div>
  )
}
