import { diagnosticCodes } from "@x-printer/shared"
import { desc, eq, lt, sql } from "drizzle-orm"
import { z } from "zod"
import { db, devices, diagnostics } from "@/api/db"
import { authorizeDevice, claimSchema } from "@/api/devices"
import { HttpError, idSchema } from "@/api/http"

const diagnostic = z.strictObject({
  eventId: z.string().regex(/^[a-f0-9]{32}$/),
  code: z.enum(diagnosticCodes),
  job: idSchema.optional(),
  status: z.int().min(400).max(599).optional(),
  detail: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .refine(value => !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]|:\/\/|Bearer\s|xp_[\w-]{43}/iu.test(value))
    .optional(),
  occurredAt: z.iso.datetime()
})
const batch = z.strictObject({
  ...claimSchema.shape,
  localIp: z.union([z.ipv4(), z.ipv6()]).optional(),
  mac: z.string().toUpperCase().pipe(z.mac()).optional(),
  events: z.array(diagnostic).min(1).max(20)
})

export async function ingest(input: unknown, hash: string, ip: string | null) {
  const payload = batch.parse(input)
  await db.transaction(async tx => {
    const { id } = await authorizeDevice(hash, payload.deviceId, tx)
    await tx.execute(sql`select pg_advisory_xact_lock(782817, hashtext(${id}))`)
    const [limited] = await tx
      .select({ id: diagnostics.eventId })
      .from(diagnostics)
      .where(sql`${diagnostics.deviceId} = ${id} and ${diagnostics.receivedAt} > now() - interval '1 minute'
        and ${diagnostics.code} not in ('printer_status', 'queue_removal')`)
      .offset(99)
      .limit(1)
    if (limited) throw new HttpError(429, "rate")
    await tx
      .insert(diagnostics)
      .values(
        payload.events.map(event => ({
          ...event,
          deviceId: id,
          ip,
          localIp: payload.localIp,
          mac: payload.mac,
          occurredAt: new Date(event.occurredAt)
        }))
      )
      .onConflictDoNothing()
  })
}

export function purgeDiagnostics() {
  return db.delete(diagnostics).where(lt(diagnostics.receivedAt, sql`now() - interval '30 days'`))
}

export function searchDiagnostics(query: string) {
  const term = z.string().trim().max(128).parse(query)
  return db
    .select({
      device: devices.remark,
      ip: diagnostics.ip,
      localIp: diagnostics.localIp,
      mac: diagnostics.mac,
      code: diagnostics.code,
      job: diagnostics.job,
      status: diagnostics.status,
      detail: diagnostics.detail,
      occurredAt: diagnostics.occurredAt,
      receivedAt: diagnostics.receivedAt
    })
    .from(diagnostics)
    .innerJoin(devices, eq(devices.id, diagnostics.deviceId))
    .where(
      term
        ? sql`strpos(lower(concat_ws(' ', ${devices.remark}, ${diagnostics.code}, ${diagnostics.job},
              ${diagnostics.status}, ${diagnostics.detail}, ${diagnostics.ip}, ${diagnostics.localIp})), lower(${term})) > 0
              or strpos(${diagnostics.mac}, ${term.toUpperCase().replaceAll("-", ":")}) > 0`
        : undefined
    )
    .orderBy(desc(diagnostics.receivedAt), desc(diagnostics.occurredAt))
    .limit(100)
}
