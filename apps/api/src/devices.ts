import { createHash, randomBytes } from "node:crypto"
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm"
import { z } from "zod"
import { db, devices, jobs, printers } from "@/api/db"
import { HttpError } from "@/api/http"

const clientId = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(value => !/[\x00-\x1f\x7f]/.test(value))
export const claimSchema = z.object({ deviceId: clientId })
export const registration = z.strictObject({
  remark: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .refine(value => !/[\x00-\x1f\x7f]/.test(value))
})
export const deviceChange = z.strictObject({ deviceId: z.uuid(), version: z.int().positive() })
const printerChange = deviceChange.extend({ printerId: z.uuid() })
export const deviceSettings = z.union([
  deviceChange.extend(registration.shape),
  printerChange.extend({ ...registration.shape, timeoutSeconds: z.int().min(20).max(3600) }),
  printerChange.extend({ enabled: z.boolean() })
])
export type Disconnect = (id: string, version: number) => void

const digest = (token: string) => createHash("sha256").update(token).digest("hex")
const issue = () => `xp_${randomBytes(32).toString("base64url")}`

export function deviceHash(request: Request) {
  const match = /^Bearer (xp_[A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "")
  if (!match) throw new HttpError(401, "unauthorized")
  return digest(match[1])
}

export async function authorizeDevice(hash: string, clientId?: string, executor: Pick<typeof db, "select"> = db) {
  const [device] = await executor
    .select({ id: devices.id, version: devices.tokenVersion })
    .from(devices)
    .where(
      and(
        eq(devices.tokenHash, hash),
        isNull(devices.deletedAt),
        clientId === undefined ? undefined : eq(devices.clientId, clientId)
      )
    )
    .for("share")
  if (!device) throw new HttpError(401, "unauthorized")
  return device
}

export function stations() {
  return db
    .select({
      id: devices.id,
      remark: devices.remark,
      version: devices.tokenVersion,
      seen: devices.seen,
      authorized: sql<boolean>`${devices.tokenHash} is not null`,
      paired: sql<boolean>`${devices.clientId} is not null`
    })
    .from(devices)
    .where(isNull(devices.deletedAt))
    .orderBy(devices.remark)
}

export async function registerDevice(remark: string) {
  const token = issue()
  const [created] = await db
    .insert(devices)
    .values({
      id: crypto.randomUUID(),
      remark,
      tokenHash: digest(token)
    })
    .onConflictDoNothing()
    .returning({ id: devices.id })
  if (!created) throw new HttpError(409, "duplicate_device")
  return { id: created.id, token }
}

function currentDevice(deviceId: string, version: number) {
  return and(eq(devices.id, deviceId), eq(devices.tokenVersion, version), isNull(devices.deletedAt))
}

export async function updateDevice(input: z.infer<typeof deviceSettings>) {
  const { deviceId, version } = input
  try {
    await db.transaction(async tx => {
      const [device] = await tx
        .select({ authorized: sql<boolean>`${devices.tokenHash} is not null` })
        .from(devices)
        .where(currentDevice(deviceId, version))
        .for("update")
      if (!device) throw new HttpError(409, "stale_device")
      const queues = await tx.select({ id: printers.id }).from(printers).where(eq(printers.deviceId, deviceId))
      const single = queues.length === 1
      if ("printerId" in input) {
        if (!queues.some(queue => queue.id === input.printerId) || ("enabled" in input && !device.authorized)) {
          throw new HttpError(409, "stale_device")
        }
      } else if (single) throw new HttpError(409, "stale_device")
      const rename = "remark" in input && (single || !("printerId" in input))
      await tx
        .update(devices)
        .set({ tokenVersion: version + 1, remark: rename ? input.remark : undefined })
        .where(eq(devices.id, deviceId))
      if (!("printerId" in input)) return
      const values =
        "enabled" in input ? { enabled: input.enabled } : { name: input.remark, timeoutSeconds: input.timeoutSeconds }
      await tx.update(printers).set(values).where(eq(printers.id, input.printerId))
    })
  } catch (error) {
    const cause = error instanceof Error ? (error.cause as { code?: string; constraint_name?: string }) : undefined
    if (cause?.code === "23505") {
      throw new HttpError(
        409,
        cause.constraint_name === "active_device_remarks" ? "duplicate_device" : "duplicate_name"
      )
    }
    throw error
  }
}

export async function changeKey(
  { deviceId, version }: z.infer<typeof deviceChange>,
  action: "rotate" | "revoke" | "delete",
  disconnect: Disconnect
) {
  const token = action === "rotate" ? issue() : null
  const remove = action === "delete"
  await db.transaction(async tx => {
    const [updated] = await tx
      .update(devices)
      .set({
        tokenHash: token ? digest(token) : null,
        tokenVersion: version + 1,
        clientId: null,
        deletedAt: remove ? sql`now()` : undefined
      })
      .where(and(currentDevice(deviceId, version), action === "revoke" ? isNotNull(devices.tokenHash) : undefined))
      .returning({ id: devices.id })
    if (!updated) throw new HttpError(409, "stale_device")
    if (remove) {
      const [pending] = await tx
        .select({ id: jobs.id })
        .from(jobs)
        .where(
          and(
            eq(jobs.deviceId, deviceId),
            inArray(jobs.state, ["queued", "leased", "printing", "review", "awaiting_reload"])
          )
        )
        .limit(1)
      if (pending) throw new HttpError(409, "device_busy")
    }
    await tx
      .update(printers)
      .set({ ready: false, fault: null, windows: null, removal: null, enabled: remove ? false : undefined })
      .where(eq(printers.deviceId, deviceId))
  })
  disconnect(deviceId, version)
  return { id: deviceId, token }
}
