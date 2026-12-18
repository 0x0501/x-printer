import { createHash, randomBytes } from "node:crypto"
import { and, eq, isNotNull, sql } from "drizzle-orm"
import { z } from "zod"
import { db, devices, printers } from "./db"
import { HttpError } from "./http"

const deviceId = z.string().trim().min(1).max(128).refine(value => !/[\x00-\x1f\x7f]/.test(value))
export const claimSchema = z.object({ deviceId })
export const registration = z.strictObject({ deviceId })
export const keyChange = registration.extend({ version: z.int().nonnegative() })
export type Disconnect = (id: string, version: number) => void

const digest = (token: string) => createHash("sha256").update(token).digest("hex")
const issue = () => `xp_${randomBytes(32).toString("base64url")}`

export function deviceHash(request: Request) {
  const match = /^Bearer (xp_[A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "")
  if (!match) throw new HttpError(401, "unauthorized")
  return digest(match[1])
}

export async function authorizeDevice(hash: string, id?: string, executor: Pick<typeof db, "select"> = db) {
  const [device] = await executor.select({ id: devices.id, version: devices.tokenVersion }).from(devices)
    .where(and(eq(devices.tokenHash, hash), id === undefined ? undefined : eq(devices.id, id))).for("share")
  if (!device) throw new HttpError(401, "unauthorized")
  return device
}

export function stations() {
  return db.select({
    id: devices.id, version: devices.tokenVersion, seen: devices.seen,
    authorized: sql<boolean>`${devices.tokenHash} is not null`
  }).from(devices).orderBy(devices.id)
}

export async function registerDevice(id: string) {
  const token = issue()
  const [created] = await db.insert(devices).values({
    id, tokenHash: digest(token), tokenVersion: 1, enabled: false, printers: []
  }).onConflictDoNothing({ target: devices.id }).returning({ id: devices.id })
  if (!created) throw new HttpError(409, "duplicate_device")
  return { id, token }
}

export async function changeKey({ deviceId, version }: z.infer<typeof keyChange>, revoke: boolean, disconnect: Disconnect) {
  const token = revoke ? null : issue()
  await db.transaction(async tx => {
    const [updated] = await tx.update(devices).set({
      tokenHash: token ? digest(token) : null, tokenVersion: version + 1, enabled: false
    }).where(and(eq(devices.id, deviceId), eq(devices.tokenVersion, version), revoke ? isNotNull(devices.tokenHash) : undefined))
      .returning({ id: devices.id })
    if (!updated) throw new HttpError(409, "stale_device")
    await tx.update(printers).set({ ready: false }).where(eq(printers.deviceId, deviceId))
  })
  disconnect(deviceId, version)
  return { id: deviceId, token }
}
