import { createHash, randomBytes } from "node:crypto"
import type { ApiKey } from "@x-printer/shared"
import { and, desc, eq, gt, inArray, isNotNull, isNull, lte, or, sql, type SQL } from "drizzle-orm"
import { z } from "zod"
import { apiKeys, db, devices, printers } from "@/api/db"
import { HttpError } from "@/api/http"

const digest = (token: string) => createHash("sha256").update(token).digest("hex")
const fields = {
  id: apiKeys.id,
  name: apiKeys.name,
  protocol: apiKeys.protocol,
  suffix: apiKeys.suffix,
  printerIds: apiKeys.printerIds,
  enabled: apiKeys.enabled,
  startsAt: apiKeys.startsAt,
  expiresAt: apiKeys.expiresAt
}
const keySettings = z
  .strictObject({
    name: z.string().trim().min(1).max(64),
    enabled: z.boolean(),
    printerIds: z
      .array(z.uuid().toLowerCase())
      .min(1)
      .refine(ids => new Set(ids).size === ids.length)
      .nullable(),
    startsAt: z.iso.datetime(),
    expiresAt: z.iso.datetime().nullable()
  })
  .refine(input => !input.expiresAt || Date.parse(input.expiresAt) > Date.parse(input.startsAt))
const newKey = keySettings.safeExtend({ protocol: z.enum(["http", "mcp"]) })

export function listApiKeys() {
  return db.select(fields).from(apiKeys).where(isNotNull(apiKeys.tokenHash)).orderBy(desc(apiKeys.startsAt))
}

async function values(input: z.infer<typeof keySettings>) {
  if (input.printerIds !== null) {
    const allowed = await db
      .select({ id: printers.id })
      .from(printers)
      .innerJoin(devices, eq(printers.deviceId, devices.id))
      .where(and(inArray(printers.id, input.printerIds), isNull(devices.deletedAt)))
    if (allowed.length !== input.printerIds.length) throw new HttpError(409, "capability")
  }
  return {
    ...input,
    startsAt: new Date(input.startsAt),
    expiresAt: input.expiresAt ? new Date(input.expiresAt) : null
  }
}

export async function createApiKey(body: unknown) {
  const { protocol, ...settings } = newKey.parse(body)
  const token = `xp_${protocol}_${randomBytes(32).toString("base64url")}`
  const [key] = await db
    .insert(apiKeys)
    .values({
      ...(await values(settings)),
      protocol,
      id: crypto.randomUUID(),
      tokenHash: digest(token),
      suffix: token.slice(-6)
    })
    .returning(fields)
  return { ...key, token }
}

export async function updateApiKey(id: string, method: "PUT" | "PATCH" | "DELETE", body?: unknown) {
  const changes =
    method === "DELETE"
      ? { enabled: false, tokenHash: null }
      : method === "PATCH"
        ? z.strictObject({ enabled: z.boolean() }).parse(body)
        : await values(keySettings.parse(body))
  const [updated] = await db
    .update(apiKeys)
    .set(changes)
    .where(and(eq(apiKeys.id, z.uuid().parse(id)), isNotNull(apiKeys.tokenHash)))
    .returning({ id: apiKeys.id })
  if (!updated) throw new HttpError(404, "key_missing")
}

async function activeKey(condition: SQL, executor: Pick<typeof db, "select">) {
  const [key] = await executor
    .select({
      id: apiKeys.id,
      protocol: apiKeys.protocol,
      name: apiKeys.name,
      printerIds: apiKeys.printerIds
    })
    .from(apiKeys)
    .where(
      and(
        condition,
        isNotNull(apiKeys.tokenHash),
        eq(apiKeys.enabled, true),
        lte(apiKeys.startsAt, sql`clock_timestamp()`),
        or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, sql`clock_timestamp()`))
      )
    )
    .for("share")
  if (!key) throw new HttpError(401, "unauthorized")
  return key
}

export type Grant = Awaited<ReturnType<typeof activeKey>>

export function authenticate(header: string | undefined, protocol: ApiKey["protocol"]) {
  const match = /^Bearer +(xp_(mcp|http)_[A-Za-z0-9_-]{43})$/i.exec(header ?? "")
  if (!match || match[2] !== protocol) throw new HttpError(401, "unauthorized")
  return activeKey(and(eq(apiKeys.protocol, protocol), eq(apiKeys.tokenHash, digest(match[1])))!, db)
}

export function recheck(key: Grant, tx: Pick<typeof db, "select">) {
  return activeKey(eq(apiKeys.id, key.id), tx)
}
