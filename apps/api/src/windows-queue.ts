import { windowsFlags, type QueueRemoval, type WindowsQueue } from "@x-printer/shared"
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm"
import { z } from "zod"
import { db, devices, diagnostics, jobs, printers } from "@/api/db"
import { deviceChange } from "@/api/devices"
import { HttpError, idSchema } from "@/api/http"
import type { Transaction } from "@/api/queue"

const dword = z.int().min(0).max(0xffffffff)
const reference = z.string().regex(/^[a-f0-9]{32}$/)
export const windowsQueue = z.strictObject({
  status: dword,
  attributes: dword,
  unreadable: z.boolean().optional(),
  blocker: z
    .strictObject({
      id: dword.positive(),
      status: dword.optional(),
      printed: dword,
      job: idSchema.optional(),
      ref: reference.optional()
    })
    .optional()
})
export const removalResult = z
  .strictObject({
    id: z.uuid(),
    state: z.enum(["accepted", "changed", "failed"]),
    error: dword.optional()
  })
  .refine(result => result.error === undefined || result.state === "failed")
const request = deviceChange.extend({ printerId: z.uuid(), ref: reference, previousId: z.uuid().nullable() })

type Queue = typeof printers.$inferSelect
type Command = { id: string; printer: string; ref: string; ttlMs: number }
const lifetime = 45000
const hex = (n: number) => "0x" + n.toString(16)

// Mirror spoolEntry.stalled. PRINTING alone is normal, ERROR | PRINTING can be stalled.
const jobFaults = 1 | 2 | 32 | 64 | 512 | 1024
const terminal = 4 | 128 | 256 | 0x800 | 0x1000
export function removableBlocker(report?: WindowsQueue | null) {
  const job = report?.blocker
  if (!job?.job || !job.ref || report?.unreadable || !job.status || !(job.status & jobFaults) || job.status & terminal)
    return
  return { ...job, job: job.job, ref: job.ref, status: job.status }
}

const freshReport = sql<boolean>`${printers.seen} > clock_timestamp() - least(30, ${printers.timeoutSeconds}) * interval '1 second'`
const eligibleJob = sql`${jobs.attempt} > 0 and ${jobs.state} not in ('leased', 'printing')`
export const canRemove = sql<boolean>`${freshReport} and ${printers.windows}->'blocker'->>'ref' is not null and exists (
  select 1 from ${jobs} where ${jobs.id} = ${printers.windows}->'blocker'->>'job'
  and ${jobs.deviceId} = ${printers.deviceId} and ${jobs.target} = ${printers.id} and ${eligibleJob}
)`

async function removalJob(tx: Transaction, printer: Queue, id: string) {
  const [job] = await tx
    .select({ jobState: jobs.state, attempt: jobs.attempt })
    .from(jobs)
    .where(and(eq(jobs.id, id), eq(jobs.deviceId, printer.deviceId), eq(jobs.target, printer.id), eligibleJob))
    .for("share")
  return job
}

function windowsDetail(report: WindowsQueue | null) {
  if (!report) return "Printer fault cleared"
  const { status, attributes, blocker } = report
  const fields = ["printer=" + hex(status), "attributes=" + hex(attributes), windowsFlags("printer", status)]
  if (attributes & 0x400) fields.push("WORK_OFFLINE")
  if (report.unreadable) fields.push("Cannot read Windows queue")
  if (blocker) {
    fields.push(`Windows job ${blocker.id}`)
    if (blocker.status !== undefined)
      fields.push("status=" + hex(blocker.status), windowsFlags("job", blocker.status), "printed=" + blocker.printed)
  }
  return fields.filter(Boolean).join(" ")
}

function audit(
  deviceId: string,
  name: string,
  ip: string | null,
  code: "printer_status" | "queue_removal",
  detail: string,
  job?: string
) {
  return {
    deviceId,
    eventId: crypto.randomUUID().replaceAll("-", ""),
    ip,
    code,
    job,
    detail: name + " · " + detail,
    occurredAt: new Date()
  }
}

function removalLog(printer: Queue, removal: QueueRemoval, ip: string | null) {
  const suffix = removal.error ? " Win32=" + removal.error : ""
  return audit(
    printer.deviceId,
    printer.name,
    ip,
    "queue_removal",
    `Windows job ${removal.spoolId} · ${removal.state}${suffix} · ${removal.id}`,
    removal.job
  )
}

export function currentRemoval(value: QueueRemoval | null, now = Date.now()): QueueRemoval | null {
  if (!value || now - value.requestedAt < lifetime) return value
  if (value.state === "pending") return { ...value, state: "expired" }
  if (value.state === "sent") return { ...value, state: "unknown" }
  return value
}

export async function requestRemoval(input: unknown, ip: string | null) {
  const { deviceId, version, printerId, ref, previousId } = request.parse(input)
  await db.transaction(async tx => {
    // Serialize with heartbeats, configuration changes and key rotation.
    const [device] = await tx
      .select({ id: devices.id })
      .from(devices)
      .where(
        and(
          eq(devices.id, deviceId),
          eq(devices.tokenVersion, version),
          isNull(devices.deletedAt),
          isNotNull(devices.clientId),
          isNotNull(devices.tokenHash)
        )
      )
      .for("update")
    if (!device) throw new HttpError(409, "stale_device")
    const [printer] = await tx
      .select()
      .from(printers)
      .where(and(eq(printers.id, printerId), eq(printers.deviceId, deviceId), isNotNull(printers.fault), freshReport))
      .for("update")
    const target = removableBlocker(printer?.windows)
    const previous = currentRemoval(printer?.removal ?? null)
    if (
      !target ||
      target.ref !== ref ||
      (previous?.id ?? null) !== previousId ||
      previous?.state === "pending" ||
      previous?.state === "sent"
    )
      throw new HttpError(409, "queue_changed")
    const job = await removalJob(tx, printer, target.job)
    if (!job) throw new HttpError(409, "queue_changed")
    if (previous && previous.state !== printer.removal?.state)
      await tx.insert(diagnostics).values(removalLog(printer, previous, ip))
    const removal: QueueRemoval = {
      id: crypto.randomUUID(),
      version,
      ref,
      job: target.job,
      ...job,
      spoolId: target.id,
      status: target.status,
      printed: target.printed,
      requestedAt: Date.now(),
      state: "pending"
    }
    await tx.update(printers).set({ removal }).where(eq(printers.id, printerId))
    await tx.insert(diagnostics).values(removalLog(printer, removal, ip))
  })
}

// Only the paired station receives a command. Delivery is committed before the
// response is sent. A lost response must never cause an automatic second delete.
export async function reconcileWindows(
  tx: Transaction,
  deviceId: string,
  version: number,
  ip: string | null,
  existing: Queue[],
  reported: { name: string; localName: string; windows: WindowsQueue | null; fault: string | null }[],
  result?: z.infer<typeof removalResult>
) {
  const incoming = new Map(reported.map(row => [row.localName, row.windows]))
  const prior = new Map(existing.map(row => [row.localName, row.windows]))
  const logs = []
  for (const row of reported) {
    const before = prior.get(row.localName) ?? null
    if (!row.windows && (!before || row.fault)) continue
    const detail = windowsDetail(row.windows)
    if (windowsDetail(before) !== detail || before?.blocker?.job !== row.windows?.blocker?.job) {
      logs.push(
        audit(
          deviceId,
          row.name,
          ip,
          "printer_status",
          detail,
          row.windows ? row.windows.blocker?.job : before?.blocker?.job
        )
      )
    }
  }
  // A flapping driver must not flood device logs or block heartbeats and removal receipts.
  if (logs.length) {
    const recent = await tx
      .select({ id: diagnostics.eventId })
      .from(diagnostics)
      .where(
        and(
          eq(diagnostics.deviceId, deviceId),
          eq(diagnostics.code, "printer_status"),
          sql`${diagnostics.receivedAt} > now() - interval '1 minute'`
        )
      )
      .limit(100)
    logs.splice(100 - recent.length)
  }
  let command: Command | undefined
  const now = Date.now()
  const awaitingResult = existing.some(
    row => currentRemoval(row.removal, now)?.state === "sent" && row.removal?.id !== result?.id
  )
  for (const printer of existing) {
    const last = printer.removal
    if (!last || (last.state !== "pending" && last.state !== "sent")) continue
    let next = currentRemoval(last, now)!
    const target = removableBlocker(incoming.get(printer.localName))
    // Configuration edits bump version too. Key rotation clears stored commands.
    if (next.state === "sent" && result?.id === last.id) {
      next = { ...last, ...result }
    } else if (next.state === "pending") {
      if (
        last.version !== version ||
        target?.ref !== last.ref ||
        target.id !== last.spoolId ||
        target.job !== last.job ||
        target.status !== last.status ||
        target.printed !== last.printed
      ) {
        next = { ...last, state: "changed" }
      } else if (!command && !awaitingResult) {
        const job = await removalJob(tx, printer, last.job)
        const remaining = last.requestedAt + lifetime - Date.now()
        if (remaining <= 0) next = { ...last, state: "expired" }
        else if (job?.jobState !== last.jobState || job.attempt !== last.attempt) next = { ...last, state: "changed" }
        else {
          next = { ...last, state: "sent" }
          command = { id: last.id, printer: printer.localName, ref: last.ref, ttlMs: Math.min(15000, remaining) }
        }
      }
    }
    if (next.state !== last.state) {
      await tx.update(printers).set({ removal: next }).where(eq(printers.id, printer.id))
      logs.push(removalLog(printer, next, ip))
    }
  }
  if (logs.length) await tx.insert(diagnostics).values(logs)
  return command
}
