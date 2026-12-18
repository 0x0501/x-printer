import { createHash, randomBytes } from "node:crypto"
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm"
import { z } from "zod"
import { db, devices, jobs, printers } from "./db"
import { HttpError } from "./http"

const deviceId = z.string().trim().min(1).max(128).refine(value => !/[\x00-\x1f\x7f]/.test(value))
export const claimSchema = z.object({ deviceId })
export const registration = z.strictObject({ remark: z.string().trim().min(1).max(80).refine(value => !/[\x00-\x1f\x7f]/.test(value)) })
export const deviceChange = z.strictObject({ deviceId, version: z.int().nonnegative() })
export const deviceSettings = z.union([deviceChange.extend(registration.shape), deviceChange.extend({
  allowed: z.boolean(), printerId: z.uuid().optional()
})])
export type Disconnect = (id: string, version: number) => void

const digest = (token: string) => createHash("sha256").update(token).digest("hex")
const issue = () => `xp_${randomBytes(32).toString("base64url")}`

export function deviceHash(request: Request) {
  const match = /^Bearer (xp_[A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "")
  if (!match) throw new HttpError(401, "unauthorized")
  return digest(match[1])
}

export async function authorizeDevice(hash: string, clientId?: string, executor: Pick<typeof db, "select"> = db) {
  const [device] = await executor.select({ id: devices.id, version: devices.tokenVersion }).from(devices)
    .where(and(eq(devices.tokenHash, hash), isNull(devices.deletedAt),
      clientId === undefined ? undefined : eq(devices.clientId, clientId))).for("share")
  if (!device) throw new HttpError(401, "unauthorized")
  return device
}

export function stations() {
  return db.select({
    id: devices.id, remark: devices.remark, allowed: devices.allowed, version: devices.tokenVersion, seen: devices.seen,
    authorized: sql<boolean>`${devices.tokenHash} is not null`, paired: sql<boolean>`${devices.clientId} is not null`
  }).from(devices).where(isNull(devices.deletedAt)).orderBy(devices.remark)
}

export async function registerDevice(remark: string) {
  const token = issue()
  const [created] = await db.insert(devices).values({
    id: crypto.randomUUID(), remark, tokenHash: digest(token), tokenVersion: 1, enabled: false, printers: []
  }).onConflictDoNothing().returning({ id: devices.id })
  if (!created) throw new HttpError(409, "duplicate_device")
  return { id: created.id, token }
}

function currentDevice(deviceId: string, version: number) {
  return and(eq(devices.id, deviceId), eq(devices.tokenVersion, version), isNull(devices.deletedAt))
}

export async function updateDevice(input: z.infer<typeof deviceSettings>) {
  const { deviceId, version } = input
  const rename = "remark" in input
  try {
    await db.transaction(async tx => {
      const values = rename ? { remark: input.remark } : { allowed: input.allowed }
      const [updated] = await tx.update(devices).set({ ...values, tokenVersion: version + 1 })
        .where(currentDevice(deviceId, version)).returning({ remark: devices.remark })
      if (!updated) throw new HttpError(409, "stale_device")
      if (!rename && input.allowed && input.printerId) {
        const [published] = await tx.update(printers).set({
          name: sql`coalesce(nullif(${printers.name}, ''), ${updated.remark})`, enabled: true
        }).where(and(eq(printers.deviceId, deviceId), eq(printers.id, input.printerId))).returning({ id: printers.id })
        if (!published) throw new HttpError(409, "stale_device")
      }
    })
  } catch (error) {
    if (error instanceof Error && (error.cause as { code?: string })?.code === "23505") {
      throw new HttpError(409, rename ? "duplicate_device" : "duplicate_name")
    }
    throw error
  }
}

export async function changeKey({ deviceId, version }: z.infer<typeof deviceChange>, action: "rotate" | "revoke" | "delete", disconnect: Disconnect) {
  const token = action === "rotate" ? issue() : null
  const remove = action === "delete"
  await db.transaction(async tx => {
    const [updated] = await tx.update(devices).set({
      tokenHash: token ? digest(token) : null, tokenVersion: version + 1, enabled: false, clientId: null,
      deletedAt: remove ? sql`now()` : undefined
    }).where(and(currentDevice(deviceId, version), action === "revoke" ? isNotNull(devices.tokenHash) : undefined))
      .returning({ id: devices.id })
    if (!updated) throw new HttpError(409, "stale_device")
    if (remove) {
      const [pending] = await tx.select({ id: jobs.id }).from(jobs).where(and(
        eq(jobs.deviceId, deviceId), inArray(jobs.state, ["queued", "leased", "printing", "review"])
      )).limit(1)
      if (pending) throw new HttpError(409, "device_busy")
    }
    await tx.update(printers).set({ ready: false, enabled: remove ? false : undefined }).where(eq(printers.deviceId, deviceId))
  })
  disconnect(deviceId, version)
  return { id: deviceId, token }
}
