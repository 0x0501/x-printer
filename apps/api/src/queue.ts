import { and, asc, count, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm"
import { z } from "zod"
import { compatible, type JobState, type PrintPolicy } from "@x-printer/shared"
import { db, devices, jobs, printers } from "./db"
import { authorizeDevice, claimSchema } from "./devices"
import { HttpError } from "./http"

export const heartbeatSchema = claimSchema.extend({
  enabled: z.boolean(),
  printers: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(256),
        color: z.boolean(),
        duplex: z.boolean()
      })
    )
    .max(128)
    .refine(list => new Set(list.map(item => item.name)).size === list.length)
})
export const eventSchema = claimSchema.extend({
  id: z.string().length(16),
  lease: z.uuid(),
  state: z.enum(["renew", "printing", "completed", "review", "retry"]),
  detail: z.string().max(2048).nullish()
})
type Job = typeof jobs.$inferSelect
type Event = z.infer<typeof eventSchema>
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
const active = inArray(jobs.state, ["queued", "leased", "printing", "review"])
const live = sql<boolean>`${printers.ready} AND ${printers.seen} > clock_timestamp() - ${printers.timeoutSeconds} * interval '1 second'`
const owner = and(eq(printers.deviceId, devices.id), isNull(devices.deletedAt))
const available = and(live, eq(printers.enabled, true))
const deadline = sql`clock_timestamp() + interval '60 seconds'`
const jobFields = {
  id: jobs.id,
  printer: jobs.destination,
  state: jobs.state,
  createdAt: jobs.createdAt,
  finishedAt: jobs.finishedAt,
  client: jobs.client,
  attempt: jobs.attempt,
  pages: jobs.pages,
  settings: jobs.settings,
  detail: sql<
    string | null
  >`case when ${jobs.detail} in ('admin', 'lease_timeout', 'capability') then ${jobs.detail} end`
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
      .set({ ready: false })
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
          ready: status.enabled,
          seen: sql`clock_timestamp()`
        }
      })
      await tx
        .insert(printers)
        .values(reported)
        .onConflictDoUpdate({
          target: [printers.deviceId, printers.localName],
          set: {
            color: sql`excluded.color`,
            duplex: sql`excluded.duplex`,
            ready: status.enabled,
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
      color: printers.color,
      duplex: printers.duplex,
      seen: printers.seen,
      timeoutSeconds: printers.timeoutSeconds
    })
    .from(printers)
    .innerJoin(devices, owner)
    .orderBy(printers.deviceId, printers.localName)
}

export function onlinePrinters({ printerId, colorMode }: PrintPolicy) {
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
        printerId === null ? undefined : eq(printers.id, printerId),
        colorMode === "color" ? eq(printers.color, true) : undefined
      )
    )
    .orderBy(printers.name)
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

export function transition(state: JobState, event: Event["state"] | "timeout", attempt: number): JobState | null {
  if (event === "completed" && (state === "printing" || state === "completed" || state === "review")) return "completed"
  if (event === "review" && (state === "printing" || state === "review")) return "review"
  if (event === "retry" && (state === "queued" || state === "failed")) return state
  if (state !== "leased" && state !== "printing") return null
  if (event === "renew") return state
  if (event === "printing") return "printing"
  if (event === "timeout" && state === "printing") return "review"
  if ((event === "retry" || event === "timeout") && state === "leased") return attempt >= 3 ? "failed" : "queued"
  return null
}

async function advance(tx: Transaction, job: Job, event: Event["state"] | "timeout", detail?: string | null) {
  const next = transition(job.state, event, job.attempt)
  if (!next) return false
  const holding = next === "leased" || next === "printing"
  if (next === job.state && !holding) return true
  await tx
    .update(jobs)
    .set({
      state: next,
      finishedAt: finishedAt(next),
      deadline: holding ? sql`least(${deadline}, ${jobs.leaseLimit})` : null,
      detail: event === "timeout" ? "lease_timeout" : (detail ?? null)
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
    if (event.state === "printing" && job.job.state === "leased") {
      try {
        await destination(tx, job.job.target, job.job.settings)
      } catch (error) {
        if (!(error instanceof HttpError)) throw error
        await advance(tx, job.job, "retry", "capability")
        return false
      }
    }
    return (await advance(tx, job.job, event.state, event.detail)) ? device.id : false
  })
}

export async function claim(clientId: string, hash: string) {
  return db.transaction(async tx => {
    const { id } = await authorizeDevice(hash, clientId, tx)
    await tx.execute(sql`select pg_advisory_xact_lock(782816, hashtext(${id}))`)
    const [head] = await tx
      .select()
      .from(jobs)
      .where(and(active, eq(jobs.deviceId, id)))
      .orderBy(asc(jobs.seq))
      .limit(1)
      .for("update")
    if (head?.state !== "queued") return null
    const [result] = await tx
      .select({ printer: printers })
      .from(devices)
      .innerJoin(printers, owner)
      .where(and(eq(printers.deviceId, id), eq(printers.id, head.target), available))
      .for("share")
    const printer = result?.printer
    if (!printer || !compatible(printer, head.settings)) return null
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

export async function status(id: string) {
  const [job] = await db.select().from(jobs).where(eq(jobs.id, id))
  if (!job) throw new HttpError(404, "missing")
  const [{ ahead }] = await db
    .select({ ahead: count() })
    .from(jobs)
    .where(and(active, eq(jobs.deviceId, job.deviceId), lt(jobs.seq, job.seq)))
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
