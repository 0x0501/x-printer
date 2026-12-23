import { and, asc, count, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm"
import type { Grant } from "@/api/api-keys"
import { z } from "zod"
import { compatible, printerFaults, type JobState, type PrintPolicy } from "@x-printer/shared"
import { db, devices, jobs, printers } from "@/api/db"
import { authorizeDevice, claimSchema } from "@/api/devices"
import { HttpError } from "@/api/http"

export const heartbeatSchema = claimSchema.extend({
  enabled: z.boolean(),
  printers: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(256),
        color: z.boolean(),
        duplex: z.boolean(),
        fault: z.enum(printerFaults).optional()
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
const active = inArray(jobs.state, ["queued", "leased", "printing", "review"])
const recent = sql<boolean>`${printers.seen} > clock_timestamp() - ${printers.timeoutSeconds} * interval '1 second'`
const live = sql<boolean>`${printers.ready} AND ${recent}`
const owner = and(eq(printers.deviceId, devices.id), isNull(devices.deletedAt))
const available = and(live, eq(printers.enabled, true))
const deadline = sql`clock_timestamp() + interval '60 seconds'`
const jobFields = {
  id: jobs.id,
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
  return db.select(jobFields).from(jobs).where(active).orderBy(jobs.seq)
}

export async function jobRecord(id: string) {
  const [job] = await db.select(jobFields).from(jobs).where(eq(jobs.id, id))
  if (!job) throw new HttpError(404, "missing")
  return job
}

export async function history(before: number | null) {
  const size = 25
  const rows = await db
    .select({ ...jobFields, seq: jobs.seq })
    .from(jobs)
    .where(before === null ? undefined : lt(jobs.seq, before))
    .orderBy(desc(jobs.seq))
    .limit(size + 1)
  return {
    jobs: rows.slice(0, size).map(({ seq: _seq, ...record }) => record),
    next: rows.length > size ? rows[size - 1].seq : null
  }
}

function finishedAt(state: JobState) {
  return state === "completed" || state === "failed" ? sql`clock_timestamp()` : null
}

export async function heartbeat(payload: z.infer<typeof heartbeatSchema>, hash: string) {
  const { deviceId: clientId, ...status } = payload
  await db.transaction(async tx => {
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
      .returning({ id: devices.id, remark: devices.remark })
    if (!device) throw new HttpError(401, "unauthorized")
    const deviceId = device.id
    const existing = await tx
      .update(printers)
      .set({ ready: false, fault: null })
      .where(eq(printers.deviceId, deviceId))
      .returning({ localName: printers.localName })
    if (status.printers.length) {
      const known = new Set(existing.map(queue => queue.localName))
      const single = !known.size && status.printers.length === 1
      const reported = status.printers.map(item => {
        known.add(item.name)
        const name = single ? device.remark : `${device.remark.slice(0, 72)} · ${known.size}`
        return {
          id: crypto.randomUUID(),
          deviceId,
          name,
          localName: item.name,
          color: item.color,
          duplex: item.duplex,
          ready: status.enabled && !item.fault,
          fault: item.fault ?? null,
          seen: sql`clock_timestamp()`
        }
      })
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
            seen: sql`excluded.seen`
          }
        })
    }
  })
}

export function catalog() {
  return db
    .select({
      id: printers.id,
      deviceId: printers.deviceId,
      name: printers.name,
      enabled: printers.enabled,
      online: live,
      fault: sql<(typeof printers.$inferSelect)["fault"]>`case when ${recent} then ${printers.fault} end`,
      color: printers.color,
      duplex: printers.duplex,
      seen: printers.seen,
      timeoutSeconds: printers.timeoutSeconds
    })
    .from(printers)
    .innerJoin(devices, owner)
    .orderBy(printers.deviceId, printers.localName)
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

export function transition(state: JobState, event: Event["state"] | "timeout", failures: number): JobState | null {
  if (event === "completed" && (state === "printing" || state === "completed" || state === "review")) return "completed"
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

async function advance(tx: Transaction, job: Job, event: Event["state"] | "timeout", detail?: string | null) {
  const failed = event === "retry" || event === "unsubmitted" || (event === "timeout" && job.state === "leased")
  const failures = job.failures + Number(failed)
  const next = transition(job.state, event, failures)
  if (!next) return false
  const holding = next === "leased" || next === "printing"
  if (next === job.state && !holding) return true
  await tx
    .update(jobs)
    .set({
      state: next,
      failures,
      finishedAt: finishedAt(next),
      deadline: holding ? sql`least(${deadline}, ${jobs.leaseLimit})` : null,
      detail: eventDetails[event] ?? detail ?? null
    })
    .where(eq(jobs.seq, job.seq))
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
    const [job] = await tx
      .select({ job: jobs, expired: sql<boolean>`${jobs.deadline} <= clock_timestamp()` })
      .from(jobs)
      .where(and(eq(jobs.id, event.id), eq(jobs.lease, event.lease), eq(jobs.deviceId, device.id)))
      .for("update")
    if (!job) return false
    if (job.expired && (event.state === "renew" || event.state === "printing")) return false
    if (event.state === "blocked" && (job.job.state === "leased" || job.job.state === "printing")) {
      const fault = z.enum(printerFaults).safeParse(event.detail)
      await tx
        .update(printers)
        .set({ ready: false, fault: fault.success ? fault.data : "offline" })
        .where(eq(printers.id, job.job.target))
    }
    if (event.state === "printing" && job.job.state === "leased") {
      try {
        await destination(tx, job.job.target, job.job.settings)
      } catch (error) {
        if (!(error instanceof HttpError)) throw error
        await advance(tx, job.job, "blocked", "capability")
        return false
      }
    }
    return (await advance(tx, job.job, event.state, event.detail)) ? device.id : false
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
              and prior.state in ('queued','leased','printing','review')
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
    return {
      id: head.id,
      lease,
      reprint: head.reprint,
      printer: printer.localName,
      objectKey: head.objectKey,
      sha256: head.sha256,
      settings: head.settings
    }
  })
}

export async function resolve(id: string, attempt: number, state: "completed" | "failed" | "queued") {
  const rows = await db
    .update(jobs)
    .set({
      state,
      finishedAt: finishedAt(state),
      lease: null,
      reprint: state === "queued" ? sql`${jobs.reprint} + 1` : undefined,
      failures: state === "queued" ? 0 : undefined,
      detail: "admin",
      deadline: null
    })
    .where(
      and(
        eq(jobs.id, id),
        eq(jobs.attempt, attempt),
        inArray(jobs.state, state === "failed" ? ["queued", "review"] : ["review"])
      )
    )
    .returning({ id: jobs.id })
  if (!rows.length) throw new HttpError(409, "stale")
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
  const owned = ownedJob(id, key)
  const [cancelled] = await tx
    .update(jobs)
    .set({ state: "cancelled", finishedAt: sql`clock_timestamp()`, lease: null, deadline: null, leaseLimit: null })
    .where(and(owned, inArray(jobs.state, ["queued", "leased"])))
    .returning({ deviceId: jobs.deviceId, state: jobs.state })
  if (cancelled) return cancelled
  const [current] = await tx.select({ state: jobs.state }).from(jobs).where(owned)
  if (!current) throw new HttpError(404, "missing")
  return { deviceId: null, state: current.state }
}

export async function status(id: string, access: Grant | "public") {
  const filter = access === "public" ? eq(jobs.id, id) : ownedJob(id, access)
  const [job] = await db.select().from(jobs).where(filter)
  if (!job) throw new HttpError(404, "missing")
  let ahead = 0
  if (!job.finishedAt) {
    const [queue] = await db
      .select({ ahead: count() })
      .from(jobs)
      .where(and(active, eq(jobs.target, job.target), lt(jobs.seq, job.seq)))
    ahead = queue.ahead
  }
  return {
    id,
    state: job.state,
    pages: job.pages,
    copies: job.settings.copies,
    createdAt: job.createdAt,
    ahead,
    destination: job.destination
  }
}
