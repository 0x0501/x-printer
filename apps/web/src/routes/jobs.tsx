import { useQuery, useQueryClient } from "@tanstack/react-query"
import { createFileRoute, Link, useHydrated } from "@tanstack/react-router"
import { ArrowRight, Check, CircleAlert, CircleCheck, Clock3, Download, History, Printer, Search } from "lucide-react"
import { useContext, useEffect, useRef, useState, type FormEvent } from "react"
import type { JobTracking, Status } from "@x-printer/shared"
import { Busy, CopyButton, ErrorText } from "@/components/shared"
import { LanguageContext } from "@/components/preferences"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Verification } from "@/components/verification"
import { ApiError, explain, request } from "@/lib/api"
import { m } from "@/paraglide/messages.js"
import type { Locale } from "@/paraglide/runtime.js"

export const Route = createFileRoute("/jobs")({
  validateSearch: (search): { id?: string } => ({ id: typeof search.id === "string" ? search.id : undefined }),
  component: Track
})

const stages = ["queued", "leased", "printing", "completed"] as const
const icons = {
  queued: Clock3,
  leased: Download,
  printing: Printer,
  completed: CircleCheck,
  cancelled: CircleAlert,
  failed: CircleAlert,
  review: CircleAlert
}

function Receipt({ job, locale }: { job: Status; locale: Locale }) {
  const Icon = icons[job.state]
  const current = stages.findIndex(stage => stage === job.state)
  const note =
    job.state === "completed"
      ? m.done()
      : job.state === "cancelled"
        ? m.job_cancelled()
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
  const { id = "" } = Route.useSearch()
  return <JobLookup key={id} id={id} />
}

type TrackedStatus = JobTracking & Status

function needsVerification(error: unknown) {
  return error instanceof ApiError && (error.status === 403 || error.status === 404)
}

function JobLookup({ id }: { id: string }) {
  const locale = useContext(LanguageContext)
  const navigate = Route.useNavigate()
  const client = useQueryClient()
  const hydrated = useHydrated()
  const last = hydrated && localStorage.getItem("recent")
  const input = useRef<HTMLInputElement>(null)
  const [value, setValue] = useState(id)
  useEffect(() => {
    if (input.current) setValue(input.current.value)
  }, [])
  const [token, setToken] = useState("")
  const [challenge, setChallenge] = useState(0)
  const [waiting, setWaiting] = useState(false)
  const [failure, setFailure] = useState<unknown>()
  const jobId = value.replace(/[\s-]/g, "").toUpperCase()
  const valid = /^[0-9A-F]{16}$/.test(jobId)
  const current = valid && jobId === id
  const { data, error, isFetching, refetch } = useQuery<JobTracking | TrackedStatus>({
    queryKey: ["status", id],
    queryFn: ({ queryKey, signal }) => {
      const grant = client.getQueryData<JobTracking>(queryKey)
      if (!grant) throw new ApiError("captcha", 403)
      return request<TrackedStatus>(`jobs/${id}`, { headers: { "X-Job-Token": grant.trackingToken }, signal })
    },
    enabled: query => current && !!query.state.data && !needsVerification(query.state.error),
    staleTime: query => (query.state.data && "state" in query.state.data ? 2500 : 0),
    refetchInterval: query => {
      const result = query.state.data
      return result && "state" in result && ["completed", "failed", "cancelled"].includes(result.state) ? false : 2500
    },
    gcTime: 0
  })
  const verified = current && !!data && !needsVerification(error)
  const job = verified && "state" in data ? data : undefined
  const message = failure ?? (current ? error : undefined)

  async function lookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!valid || waiting) return
    if (verified) return void refetch()
    if (!token) return
    const form = event.currentTarget
    setWaiting(true)
    setFailure(undefined)
    try {
      const result = await request<TrackedStatus>(`jobs/${jobId}`, { headers: { "X-Cap-Token": token } })
      if (!form.isConnected) return
      client.setQueryData(["status", jobId], result)
      if (id !== jobId) await navigate({ search: { id: jobId } })
    } catch (error) {
      setFailure(error)
    } finally {
      setToken("")
      setChallenge(value => value + 1)
      setWaiting(false)
    }
  }

  return (
    <div className="center-page">
      <section className="entry panel">
        <form className="entry-form" onSubmit={lookup}>
          <h1>{m.track({}, { locale })}</h1>
          <div className={verified ? "query link-input" : "query grid gap-3"}>
            <Input
              name="job"
              required
              aria-label={m.job_id({}, { locale })}
              autoCapitalize="characters"
              spellCheck={false}
              placeholder={m.query_tip({}, { locale })}
              ref={input}
              defaultValue={id}
              readOnly={waiting}
              onChange={event => {
                setValue(event.target.value)
                setFailure(undefined)
              }}
            />
            {!verified && <Verification key={challenge} onToken={setToken} />}
            {value && !valid && (jobId.length >= 16 || value === id) && <ErrorText text={m.no_job({}, { locale })} />}
            <Button
              type="submit"
              className="justify-self-end"
              caption={!verified}
              size="icon"
              label={m.check({}, { locale })}
              disabled={!valid || waiting || (verified ? isFetching : !token)}
            >
              <Search />
            </Button>
          </div>
          <ErrorText text={message ? explain(message) : undefined} />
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
        {current && isFetching && !job && <Busy />}
        {job && <Receipt job={job} locale={locale} />}
      </section>
    </div>
  )
}
