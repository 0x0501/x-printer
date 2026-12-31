import { useQuery, useQueryClient } from "@tanstack/react-query"
import { createFileRoute, Link, useHydrated } from "@tanstack/react-router"
import {
  ArrowRight,
  Check,
  CircleAlert,
  CircleCheck,
  Clock3,
  Download,
  History,
  Printer,
  RotateCcw,
  Search,
  X
} from "lucide-react"
import { useEffect, useRef, useState, type FormEvent } from "react"
import { reviewActions, type JobTracking, type ReviewAction, type Status } from "@x-printer/shared"
import { JobActivity, QueueNotes, reloadMessage } from "@/components/job-activity"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog"
import { Busy, CopyButton, ErrorText } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Verification } from "@/components/verification"
import { ApiError, explain, request } from "@/lib/api"
import { m } from "@/paraglide/messages.js"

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
  awaiting_reload: RotateCcw,
  review: CircleAlert
}

function ReviewControls({
  job,
  submission,
  refresh
}: {
  job: TrackedStatus
  submission: string
  refresh: () => Promise<unknown>
}) {
  const [action, setAction] = useState<ReviewAction>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<unknown>()
  const options = {
    mark_printed: { label: m.confirm(), icon: Check },
    requeue: { label: m.retry(), icon: RotateCcw },
    cancel: { label: m.stop(), icon: X }
  }
  const reload = job.state === "awaiting_reload"
  async function submit(continuePrinting = false) {
    if ((!action && !continuePrinting) || saving) return
    setSaving(true)
    setError(undefined)
    try {
      const decision = reload ? (continuePrinting ? "confirm-reload" : "cancel-reload") : "resolve"
      await request(`jobs/${job.id}/${decision}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Job-Token": job.trackingToken,
          "X-Job-Submission": submission
        },
        body: JSON.stringify(reload ? { confirmed: true, attempt: job.attempt } : { action, attempt: job.attempt })
      })
      setAction(undefined)
    } catch (error) {
      setError(error)
    } finally {
      await refresh()
      setSaving(false)
    }
  }
  return (
    <div className="mt-4 mx-(--panel-pad) flex flex-wrap gap-2">
      {reload && (
        <>
          <Button label={m.reload_confirm()} caption disabled={saving} onClick={() => void submit(true)}>
            <Check />
          </Button>
          {!!error && !action && <ErrorText text={explain(error)} />}
        </>
      )}
      {reviewActions
        .filter(value => !reload || value === "cancel")
        .map(value => {
          const { label, icon: Icon } = options[value]
          return (
            <Button
              key={value}
              variant={value === "mark_printed" ? "default" : "outline"}
              label={label}
              caption
              disabled={saving}
              onClick={() => {
                setError(undefined)
                setAction(value)
              }}
            >
              <Icon />
            </Button>
          )
        })}
      <Dialog
        open={!!action}
        onOpenChange={open => {
          if (!open && !saving) setAction(undefined)
        }}
      >
        <DialogContent showCloseButton={false}>
          {action && (
            <>
              <DialogTitle>
                {options[action].label} · {job.id}
              </DialogTitle>
              <DialogDescription>
                {job.manualDuplex && action !== "cancel" ? m[`pass_${action}`]() : m[`review_${action}`]()}
              </DialogDescription>
              {!!error && <ErrorText text={explain(error)} />}
              <DialogFooter>
                <Button
                  label={m.doc_close()}
                  caption
                  variant="outline"
                  disabled={saving}
                  onClick={() => setAction(undefined)}
                />
                <Button
                  label={options[action].label}
                  caption
                  variant={action === "cancel" ? "destructive" : "default"}
                  disabled={saving}
                  onClick={() => void submit()}
                />
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}

function readItem(storage: "localStorage" | "sessionStorage", key: string) {
  try {
    return window[storage].getItem(key)
  } catch {
    return null
  }
}

function Receipt({ job, refresh }: { job: TrackedStatus; refresh: () => Promise<unknown> }) {
  const key = `job-submission:${job.id}`
  const submission = readItem("localStorage", key) ?? readItem("sessionStorage", key)
  useEffect(() => {
    if (!submission || !["completed", "cancelled", "failed"].includes(job.state)) return
    for (const storage of ["localStorage", "sessionStorage"] as const) {
      if (readItem(storage, key)) window[storage].removeItem(key)
    }
  }, [key, submission, job.state])
  const Icon = icons[job.state]
  const current = stages.findIndex(stage => stage === job.state)
  const note =
    job.state === "awaiting_reload" && job.manualDuplex
      ? reloadMessage(job.manualDuplex)
      : job.state === "completed"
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
  const needsOwner = job.state === "review" || job.state === "awaiting_reload"
  return (
    <section className="result" data-state={job.state} role="status" aria-live="polite">
      <div className="receipt-title" key={job.state}>
        <Icon size={20} />
        <div>
          <h2>
            {m[job.state]()}
            {job.manualDuplex &&
              !["awaiting_reload", "completed", "cancelled", "failed"].includes(job.state) &&
              ` · ${job.manualDuplex.side === "front" ? m.front_pass() : m.back_pass()}`}
          </h2>
          <p>{note}</p>
          <QueueNotes job={job} />
          {needsOwner && !submission && <p>{m.review_other()}</p>}
        </div>
      </div>
      {needsOwner && submission && (
        <ReviewControls key={`${job.state}-${job.attempt}`} job={job} submission={submission} refresh={refresh} />
      )}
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
          <dd>{new Date(job.createdAt).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" })}</dd>
        </div>
      </dl>
      <div className="mx-(--panel-pad) mb-4">
        <JobActivity events={job.events} />
      </div>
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
  const navigate = Route.useNavigate()
  const client = useQueryClient()
  const hydrated = useHydrated()
  const last = hydrated && readItem("localStorage", "recent")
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
  const lookupError = failure ?? (current ? error : undefined)
  const invalid = value && !valid && (jobId.length >= 16 || value === id)
  const message = invalid ? m.no_job() : lookupError ? explain(lookupError) : undefined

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
          <h1>{m.track()}</h1>
          <div className={verified ? "query link-input" : "query grid gap-3"}>
            <Input
              name="job"
              required
              aria-label={m.job_id()}
              autoCapitalize="characters"
              spellCheck={false}
              placeholder={m.query_tip()}
              ref={input}
              defaultValue={id}
              readOnly={waiting}
              onChange={event => {
                setValue(event.target.value)
                setFailure(undefined)
              }}
            />
            {!verified && <Verification key={challenge} onToken={setToken} />}
            <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
              {!verified && <ErrorText text={message} />}
              <Button
                type="submit"
                className="ml-auto"
                caption={!verified}
                size="icon"
                label={m.check()}
                disabled={!valid || waiting || (verified ? isFetching : !token)}
              >
                <Search />
              </Button>
            </div>
          </div>
          {verified && <ErrorText text={message} />}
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
        {job && <Receipt job={job} refresh={refetch} />}
      </section>
    </div>
  )
}
