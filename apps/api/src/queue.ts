import { and, asc, desc, eq, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm"
import type { Grant } from "@/api/api-keys"
import { z } from "zod"
import {
  compatible,
  jobReasons,
  printerFaults,
  reviewActions,
  type JobEvent,
  type JobState,
  type ManualProgress,
  type PrintPolicy,
  type QueueStatus
} from "@x-printer/shared"
import { db, devices, jobEvents, jobs, pdfObjects, printers } from "@/api/db"
import { authorizeDevice, claimSchema } from "@/api/devices"
import { HttpError } from "@/api/http"
import {
  canRemove,
  currentRemoval,
  reconcileWindows,
  removableBlocker,
  removalResult,
  windowsQueue
} from "@/api/windows-queue"

export const heartbeatSchema = claimSchema.extend({
  enabled: z.boolean(),
  removalResult: removalResult.optional(),
  printers: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(256),
        color: z.boolean(),
        duplex: z.boolean(),
        fault: z.enum(printerFaults).optional(),
        windows: windowsQueue.optional()
      })
    )
    .max(128)
    .refine(list => new Set(list.map(item => item.name)).size === list.length)
})
export const eventSchema = claimSchema.extend({
  id: z.string().length(16),
  lease: z.uuid(),
  state: z.enum([
    "renew",
    "printing",
    "completed",
    "review",
    "retry",
    "blocked",
    "invalid",
    "unsupported",
    "unsubmitted",
    "reconcile"
  ]),
  detail: z.string().max(2048).nullish()
})
type Job = typeof jobs.$inferSelect
type Event = z.infer<typeof eventSchema>
export type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
const active = inArray(jobs.state, ["queued", "leased", "printing", "review", "awaiting_reload"])
const recent = sql<boolean>`${printers.seen} > clock_timestamp() - ${printers.timeoutSeconds} * interval '1 second'`
const live = sql<boolean>`${printers.ready} AND ${recent}`
const owner = and(eq(printers.deviceId, devices.id), isNull(devices.deletedAt))
const available = and(live, eq(printers.enabled, true))
const deadline = sql`clock_timestamp() + interval '60 seconds'`
const liveLease = sql`${jobs.deadline} > clock_timestamp() and ${jobs.leaseLimit} > clock_timestamp()`
const atPrinter = eq(printers.id, jobs.target)
const waitMinutes = sql<number>`case when ${jobs.state} = 'queued' then
  greatest(0, floor(extract(epoch from (now() - ${jobs.createdAt})) / 60)::integer) else 0 end`
const manualProgress = sql<ManualProgress | null>`case when ${jobs.frontKey} is not null then
  json_build_object('side', case when ${jobs.backSide} then 'back' else 'front' end,
    'sheets', ((${jobs.pages} + 1) / 2) * (${jobs.settings}->>'copies')::integer,
    'reloadOrder', coalesce(${jobs.settings}->>'reloadOrder', 'reverse')) end`
const reloadBlocker = sql<string | null>`case when ${jobs.state} = 'queued' then (
  select prior.id from print_jobs prior where prior.target = ${jobs.target}
    and prior.seq < ${jobs.seq} and prior.state = 'awaiting_reload'
) end`
const blockingJobId = sql<string | null>`case when ${jobs.state} = 'queued' then (
  select prior.id from print_jobs prior
  where prior.target = ${jobs.target} and prior.seq < ${jobs.seq} and prior.state = 'review'
) end`
const printerProblem = sql<QueueStatus["printerProblem"]>`case
  when ${jobs.state} not in ('queued', 'review', 'awaiting_reload') then null
  when not ${printers.enabled} then 'disabled'
  when not (${recent}) then 'offline'
  when ${printers.fault} is not null then ${printers.fault}
  when not ${printers.ready} then 'not_ready'
  when (not ${printers.color} and (${jobs.settings}->>'color')::boolean)
    or (not ${printers.duplex} and (${jobs.settings}->>'duplex')::boolean) then 'capability'
end`
const events = sql<JobEvent[]>`(
  select coalesce(json_agg(json_build_object(
    'state', e.state, 'attempt', e.attempt, 'source', e.source, 'reason', e.reason,
    'at', to_char(e.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  ) order by e.seq), '[]'::json) from job_events e where e.job_id = ${jobs.id}
)`

export function recordState(
  tx: Transaction,
  job: Pick<Job, "id" | "attempt" | "state">,
  source: JobEvent["source"],
  detail?: string | null
) {
  const reason = jobReasons.find(value => value === detail)
  return tx.insert(jobEvents).values({ jobId: job.id, attempt: job.attempt, state: job.state, source, reason })
}

const jobFields = {
  id: jobs.id,
  blockingJobId: sql<string | null>`coalesce(${blockingJobId}, ${reloadBlocker})`,
  manualDuplex: manualProgress,
  waitMinutes,
  printerProblem,
  printer: jobs.destination,
  state: jobs.state,
  createdAt: jobs.createdAt,
  finishedAt: jobs.finishedAt,
  hasFile: sql<boolean>`${jobs.fileDeletedAt} is null`,
  client: jobs.client,
  attempt: jobs.attempt,
  pages: jobs.pages,
  settings: jobs.settings,
  detail: sql<
    string | null
  >`case when ${jobs.detail} in ('admin', 'lease_timeout', 'capability', 'invalid_pdf', 'reconciliation') then ${jobs.detail} end`
}

export function printQueue() {
  return db.select(jobFields).from(jobs).innerJoin(printers, atPrinter).where(active).orderBy(jobs.seq)
}

export async function jobRecord(id: string) {
  const [job] = await db
    .select({ ...jobFields, events })
    .from(jobs)
    .innerJoin(printers, atPrinter)
    .where(eq(jobs.id, id))
  if (!job) throw new HttpError(404, "missing")
  return job
}

export async function history(before: number | null) {
  const size = 25
  const rows = await db
    .select({ ...jobFields, seq: jobs.seq })
    .from(jobs)
    .innerJoin(printers, atPrinter)
    .where(before === null ? undefined : lt(jobs.seq, before))
    .orderBy(desc(jobs.seq))
    .limit(size + 1)
  return {
    jobs: rows.slice(0, size).map(({ seq: _seq, ...record }) => record),
    next: rows.length > size ? rows[size - 1].seq : null
  }
}

function finishedAt(state: JobState) {
  return state === "completed" || state === "failed" || state === "cancelled" ? sql`clock_timestamp()` : null
}

export async function heartbeat(payload: z.infer<typeof heartbeatSchema>, hash: string, ip: string | null = null) {
  const { deviceId: clientId, ...status } = payload
  return db.transaction(async tx => {
    const [device] = await tx
      .update(devices)
      .set({ clientId, seen: sql`clock_timestamp()` })
      .where(
        and(
          eq(devices.tokenHash, hash),
          isNull(devices.deletedAt),
          or(isNull(devices.clientId), eq(devices.clientId, clientId))
        )
      )
      .returning({ id: devices.id, remark: devices.remark, version: devices.tokenVersion })
    if (!device) throw new HttpError(401, "unauthorized")
    const deviceId = device.id
    const existing = await tx.select().from(printers).where(eq(printers.deviceId, deviceId))
    const reportedNames = new Set(status.printers.map(item => item.name))
    const missing = existing.filter(row => !reportedNames.has(row.localName)).map(row => row.id)
    if (missing.length)
      await tx.update(printers).set({ ready: false, fault: null, windows: null }).where(inArray(printers.id, missing))
    const known = new Map(existing.map(queue => [queue.localName, queue.name]))
    const single = !known.size && status.printers.length === 1
    const reported = status.printers.map(item => {
      const name =
        known.get(item.name) ?? (single ? device.remark : `${device.remark.slice(0, 72)} · ${known.size + 1}`)
      known.set(item.name, name)
      const report = item.fault && item.windows ? item.windows : null
      const blocker = report?.blocker
      const windows =
        report && blocker?.ref && (!status.enabled || !removableBlocker(report))
          ? { ...report, blocker: { ...blocker, ref: undefined } }
          : report
      return {
        id: crypto.randomUUID(),
        deviceId,
        name,
        localName: item.name,
        color: item.color,
        duplex: item.duplex,
        ready: status.enabled && !item.fault,
        fault: item.fault ?? null,
        windows,
        seen: sql`clock_timestamp()`
      }
    })
    const command = await reconcileWindows(tx, deviceId, device.version, ip, existing, reported, status.removalResult)
    if (reported.length) {
      await tx
        .insert(printers)
        .values(reported)
        .onConflictDoUpdate({
          target: [printers.deviceId, printers.localName],
          set: {
            color: sql`case when excluded.fault is null then excluded.color else ${printers.color} end`,
            duplex: sql`case when excluded.fault is null then excluded.duplex else ${printers.duplex} end`,
            ready: sql`excluded.ready`,
            fault: sql`excluded.fault`,
            windows: sql`excluded.windows`,
            seen: sql`excluded.seen`
          }
        })
    }
    return command
  })
}

export async function catalog() {
  const rows = await db
    .select({
      id: printers.id,
      deviceId: printers.deviceId,
      name: printers.name,
      enabled: printers.enabled,
      online: live,
      windows: printers.windows,
      removal: printers.removal,
      canRemove,
      fault: sql<(typeof printers.$inferSelect)["fault"]>`case when ${recent} then ${printers.fault} end`,
      color: printers.color,
      duplex: printers.duplex,
      seen: printers.seen,
      timeoutSeconds: printers.timeoutSeconds
    })
    .from(printers)
    .innerJoin(devices, owner)
    .orderBy(printers.deviceId, printers.localName)
  return rows.map(({ canRemove, ...row }) => {
    let windows = row.fault ? row.windows : null
    if (windows?.blocker?.ref && (!canRemove || !removableBlocker(windows)))
      windows = { ...windows, blocker: { ...windows.blocker, ref: undefined } }
    return { ...row, windows, removal: currentRemoval(row.removal) }
  })
}

function allowedPrinter(column: typeof printers.id | typeof jobs.target, ids: Grant["printerIds"]) {
  return ids === null ? undefined : inArray(column, ids)
}

export function onlinePrinters({ printerId, colorMode }: PrintPolicy, allowed: Grant["printerIds"] = null) {
  return db
    .select({
      id: printers.id,
      name: printers.name,
      duplex: printers.duplex,
      color: colorMode === "mono" ? sql<boolean>`false` : printers.color
    })
    .from(printers)
    .innerJoin(devices, owner)
    .where(
      and(
        available,
        allowedPrinter(printers.id, allowed),
        printerId === null ? undefined : eq(printers.id, printerId),
        colorMode === "color" ? eq(printers.color, true) : undefined
      )
    )
    .orderBy(printers.name)
}

export async function printerStatus(key: Grant, name: string) {
  const [printer] = await db
    .select({
      id: printers.id,
      name: printers.name,
      online: live,
      fault: sql<(typeof printers.$inferSelect)["fault"]>`case when ${recent} then ${printers.fault} end`,
      color: printers.color,
      duplex: printers.duplex,
      seen: printers.seen
    })
    .from(printers)
    .innerJoin(devices, owner)
    .where(and(allowedPrinter(printers.id, key.printerIds), eq(printers.name, name), eq(printers.enabled, true)))
  if (!printer) throw new HttpError(404, "printer_missing")
  return printer
}

export async function destination(tx: Transaction, id: string, settings: Job["settings"]) {
  const [result] = await tx
    .select({ printer: printers })
    .from(devices)
    .innerJoin(printers, owner)
    .where(and(eq(printers.id, id), available))
    .for("share")
  const printer = result?.printer
  if (!printer || !compatible(printer, settings)) throw new HttpError(409, "capability")
  return printer
}

function passResult(job: Pick<Job, "frontKey" | "backSide">) {
  return job.frontKey && !job.backSide ? "awaiting_reload" : "completed"
}

export function transition(
  state: JobState,
  event: Event["state"] | "timeout",
  failures: number,
  job?: Pick<Job, "frontKey" | "backSide">
): JobState | null {
  if (event === "completed" && (state === "printing" || state === "completed" || state === "review"))
    return job ? passResult(job) : "completed"
  if (event === "review" && (state === "printing" || state === "review")) return "review"
  if (event === "reconcile" && (state === "leased" || state === "review")) return "review"
  if (event === "invalid" && (state === "leased" || state === "failed")) return "failed"
  if (event === "unsupported" && (state === "printing" || state === "failed")) return "failed"
  if (event === "blocked" && (state === "leased" || state === "printing" || state === "queued")) return "queued"
  if ((event === "retry" || event === "unsubmitted") && (state === "queued" || state === "failed")) return state
  if (state !== "leased" && state !== "printing") return null
  if (event === "renew") return state
  if (event === "printing") return "printing"
  if (event === "timeout" && state === "printing") return "review"
  if (event === "unsubmitted" || ((event === "retry" || event === "timeout") && state === "leased"))
    return failures >= 3 ? "failed" : "queued"
  return null
}

const eventDetails: Partial<Record<Event["state"] | "timeout", string>> = {
  timeout: "lease_timeout",
  invalid: "invalid_pdf",
  unsupported: "capability",
  reconcile: "reconciliation"
}

async function advance(
  tx: Transaction,
  job: Job,
  event: Event["state"] | "timeout",
  detail?: string | null,
  guard?: SQL
) {
  const failed = event === "retry" || event === "unsubmitted" || (event === "timeout" && job.state === "leased")
  const failures = job.failures + Number(failed)
  const next = transition(job.state, event, failures, job)
  if (!next) return false
  const holding = next === "leased" || next === "printing"
  if (next === job.state && !holding) return true
  const reason = eventDetails[event] ?? detail ?? null
  const [updated] = await tx
    .update(jobs)
    .set({
      state: next,
      failures,
      lease: next === "awaiting_reload" ? null : undefined,
      leaseLimit: next === "awaiting_reload" ? null : undefined,
      finishedAt: finishedAt(next),
      deadline: holding ? sql`least(${deadline}, ${jobs.leaseLimit})` : null,
      detail: reason
    })
    .where(and(eq(jobs.seq, job.seq), guard))
    .returning({ seq: jobs.seq })
  if (!updated) return false
  if (next !== job.state) {
    await recordState(
      tx,
      { id: job.id, attempt: job.attempt, state: next },
      event === "timeout" ? "timeout" : "device",
      reason
    )
  }
  return true
}

export async function reap() {
  return db.transaction(async tx => {
    const expired = await tx
      .select()
      .from(jobs)
      .where(lt(jobs.deadline, sql`now()`))
      .for("update")
    for (const job of expired) await advance(tx, job, "timeout")
    return expired.length > 0
  })
}

export async function report(event: Event, hash: string) {
  return db.transaction(async tx => {
    const device = await authorizeDevice(hash, event.deviceId, tx)
    const guard = event.state === "renew" || event.state === "printing" ? liveLease : undefined
    const [job] = await tx
      .select()
      .from(jobs)
      .where(and(eq(jobs.id, event.id), eq(jobs.lease, event.lease), eq(jobs.deviceId, device.id), guard))
      .for("update")
    if (!job) return false
    if (event.state === "blocked" && (job.state === "leased" || job.state === "printing")) {
      const fault = z.enum(printerFaults).safeParse(event.detail)
      await tx
        .update(printers)
        .set({ ready: false, fault: fault.success ? fault.data : "offline" })
        .where(eq(printers.id, job.target))
    }
    if (event.state === "printing" && job.state === "leased") {
      try {
        await destination(tx, job.target, job.settings)
      } catch (error) {
        if (!(error instanceof HttpError)) throw error
        await advance(tx, job, "blocked", "capability", guard)
        return false
      }
    }
    return (await advance(tx, job, event.state, event.detail, guard)) ? device.id : false
  })
}

export async function claim(clientId: string, hash: string, eligible: string[]) {
  return db.transaction(async tx => {
    const { id } = await authorizeDevice(hash, clientId, tx)
    await tx.execute(sql`select pg_advisory_xact_lock(782816, hashtext(${id}))`)
    const [result] = await tx
      .select({ head: jobs, printer: printers })
      .from(jobs)
      .innerJoin(printers, and(eq(printers.id, jobs.target), eq(printers.deviceId, id)))
      .where(
        and(
          eq(jobs.state, "queued"),
          eq(jobs.deviceId, id),
          available,
          inArray(printers.localName, eligible),
          sql`(${printers.color} or not (${jobs.settings}->>'color')::boolean)
          and (${printers.duplex} or not (${jobs.settings}->>'duplex')::boolean)
          and not exists (
            select 1 from print_jobs prior
            where prior.target = ${jobs.target} and prior.seq < ${jobs.seq}
              and prior.state in ('queued','leased','printing','review','awaiting_reload')
          )`
        )
      )
      .orderBy(asc(jobs.seq))
      .limit(1)
      .for("update")
    if (!result) return null
    const { head, printer } = result
    const lease = crypto.randomUUID()
    await tx
      .update(jobs)
      .set({
        state: "leased",
        lease,
        deadline,
        leaseLimit: sql`clock_timestamp() + interval '10 minutes'`,
        attempt: head.attempt + 1,
        detail: null
      })
      .where(eq(jobs.seq, head.seq))
    await recordState(tx, { id: head.id, attempt: head.attempt + 1, state: "leased" }, "device")
    // The Windows station sees an ordinary simplex PDF. Its execution journal
    // distinguishes pass changes and deliberate retries by reprint.
    const pass = head.backSide ? head.backKey : head.frontKey
    let sha256 = head.sha256
    if (pass) {
      const [pdf] = await tx.select().from(pdfObjects).where(eq(pdfObjects.objectKey, pass))
      if (!pdf?.sha256) throw new HttpError(500, "storage")
      sha256 = pdf.sha256
    }
    return {
      id: head.id,
      lease,
      reprint: head.reprint,
      printer: printer.localName,
      objectKey: pass ?? head.objectKey,
      sha256,
      settings: pass ? { ...head.settings, copies: 1, duplex: false } : head.settings
    }
  })
}

export const reviewInput = z.strictObject({
  attempt: z.int().positive().describe("Current attempt from get_print_progress while the job is in review."),
  action: z.enum(reviewActions)
})

export function resolve(
  id: string,
  attempt: number,
  state: "completed" | "failed" | "queued",
  from?: "queued" | "review" | "awaiting_reload"
) {
  if (state === "failed" && !from) throw new HttpError(400, "invalid")
  if (from === "queued" && state !== "failed") throw new HttpError(400, "invalid")
  if (from === "awaiting_reload" && state === "completed") throw new HttpError(400, "invalid")
  return db.transaction(async tx => {
    const [job] = await tx.select().from(jobs).where(eq(jobs.id, id)).for("update")
    if (!job || job.attempt !== attempt || job.state !== (from ?? "review")) throw new HttpError(409, "stale")
    return applyDecision(tx, job, state, "admin")
  })
}

export type Submitter = {
  submission: string
  authorizeRequeue: (code: string, target: string, settings: Job["settings"]) => Promise<void>
}

export const reloadInput = z.strictObject({
  attempt: z.int().positive().describe("Current attempt from get_print_progress while awaiting_reload."),
  confirmed: z.literal(true)
})

export async function confirmReload(
  tx: Transaction,
  id: string,
  attempt: number,
  owner: Grant | Submitter,
  cancel = false
) {
  const job = await lockOwned(tx, id, attempt, owner, "awaiting_reload")
  if (!cancel && "submission" in owner && job.access) await owner.authorizeRequeue(job.access, job.target, job.settings)
  return applyDecision(tx, job, cancel ? "cancelled" : "queued", "submission" in owner ? "owner" : owner.protocol)
}

async function lockOwned(
  tx: Transaction,
  id: string,
  attempt: number,
  owner: Grant | Submitter,
  state: "review" | "awaiting_reload"
) {
  const filter =
    "submission" in owner
      ? and(eq(jobs.id, id), eq(jobs.submission, owner.submission), isNull(jobs.apiKeyId))
      : ownedJob(id, owner)
  const [job] = await tx.select().from(jobs).where(filter).for("update")
  if (!job) throw new HttpError(404, "missing")
  if (job.state !== state || job.attempt !== attempt) throw new HttpError(409, "stale")
  return job
}

export async function resolveReview(
  tx: Transaction,
  id: string,
  input: z.infer<typeof reviewInput>,
  owner: Grant | Submitter
) {
  const job = await lockOwned(tx, id, input.attempt, owner, "review")
  if (input.action === "requeue" && "submission" in owner && job.access) {
    await owner.authorizeRequeue(job.access, job.target, job.settings)
  }
  const states = { mark_printed: "completed", requeue: "queued", cancel: "cancelled" } as const
  const source = "submission" in owner ? "owner" : owner.protocol
  return applyDecision(tx, job, states[input.action], source)
}

type Decision = "completed" | "failed" | "queued" | "cancelled"

export function decisionResult(
  current: Pick<Job, "state" | "frontKey" | "backSide" | "reprint">,
  decision: Decision
): Pick<Job, "state" | "backSide" | "reprint"> {
  const state = decision === "completed" ? passResult(current) : decision
  return {
    state,
    backSide: current.backSide || (current.state === "awaiting_reload" && state === "queued"),
    reprint: current.reprint + Number(state === "queued")
  }
}

async function applyDecision(
  tx: Transaction,
  current: Job,
  decision: Decision,
  source: "admin" | "owner" | "http" | "mcp"
) {
  const result = decisionResult(current, decision)
  const [job] = await tx
    .update(jobs)
    .set({
      ...result,
      finishedAt: finishedAt(result.state),
      lease: null,
      leaseLimit: null,
      failures: result.state === "queued" ? 0 : undefined,
      detail: source,
      deadline: null
    })
    .where(eq(jobs.seq, current.seq))
    .returning({ id: jobs.id, state: jobs.state, attempt: jobs.attempt, deviceId: jobs.deviceId })
  if (!job) throw new HttpError(409, "stale")
  await recordState(tx, job, source)
  return job
}

function apiJobAccess(key: Grant) {
  return and(eq(jobs.apiKeyId, key.id), allowedPrinter(jobs.target, key.printerIds))
}

function ownedJob(id: string, key: Grant) {
  return and(eq(jobs.id, id), apiJobAccess(key))
}

export async function previousPrint(key: Grant, request: { requestId: string; requestHash: string }) {
  const [job] = await db
    .select({ id: jobs.id, requestHash: jobs.requestHash })
    .from(jobs)
    .where(and(apiJobAccess(key), eq(jobs.requestId, request.requestId)))
  if (!job) return
  if (job.requestHash !== request.requestHash) throw new HttpError(409, "submission_conflict")
  return { id: job.id }
}

export function apiJobHistory(key: Grant, filter: { requestId?: string; printer?: string; limit: number }) {
  return db
    .select({
      id: jobs.id,
      requestId: jobs.requestId,
      destination: jobs.destination,
      state: jobs.state,
      pages: jobs.pages,
      copies: sql<number>`(${jobs.settings}->>'copies')::integer`,
      createdAt: jobs.createdAt
    })
    .from(jobs)
    .where(
      and(
        apiJobAccess(key),
        filter.requestId ? eq(jobs.requestId, filter.requestId) : undefined,
        filter.printer ? eq(jobs.destination, filter.printer) : undefined
      )
    )
    .orderBy(desc(jobs.seq))
    .limit(filter.limit)
}

export async function cancelJob(tx: Transaction, id: string, key: Grant) {
  const [current] = await tx
    .select({ seq: jobs.seq, state: jobs.state })
    .from(jobs)
    .where(ownedJob(id, key))
    .for("update")
  if (!current) throw new HttpError(404, "missing")
  if (current.state !== "queued" && current.state !== "leased" && current.state !== "awaiting_reload")
    return { deviceId: null, state: current.state }
  const [cancelled] = await tx
    .update(jobs)
    .set({ state: "cancelled", finishedAt: sql`clock_timestamp()`, lease: null, deadline: null, leaseLimit: null })
    .where(eq(jobs.seq, current.seq))
    .returning({ id: jobs.id, deviceId: jobs.deviceId, state: jobs.state, attempt: jobs.attempt })
  await recordState(tx, cancelled, key.protocol)
  return cancelled
}

export async function status(id: string, access: Grant | "public") {
  const filter = access === "public" ? eq(jobs.id, id) : ownedJob(id, access)
  const [job] = await db
    .select({
      id: jobs.id,
      state: jobs.state,
      attempt: jobs.attempt,
      pages: jobs.pages,
      copies: sql<number>`(${jobs.settings}->>'copies')::integer`,
      createdAt: jobs.createdAt,
      destination: jobs.destination,
      events,
      waitMinutes,
      printerProblem,
      manualDuplex: manualProgress,
      blockedByReload: sql<boolean>`(${reloadBlocker}) is not null`,
      blockedByReview: sql<boolean>`(${blockingJobId}) is not null`,
      ahead: sql<number>`case when ${jobs.finishedAt} is null then (
        select count(*)::integer from print_jobs prior
        where prior.target = ${jobs.target} and prior.seq < ${jobs.seq}
        and prior.state in ('queued','leased','printing','review','awaiting_reload')
      ) else 0 end`
    })
    .from(jobs)
    .innerJoin(printers, atPrinter)
    .where(filter)
  if (!job) throw new HttpError(404, "missing")
  return job
}
