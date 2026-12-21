import { createHash, randomBytes } from "node:crypto"
import { S3Client } from "bun"
import { and, desc, eq, gt, isNull, lte, or, sql } from "drizzle-orm"
import { PDFDocument } from "pdf-lib"
import { z } from "zod"
import { colorModes, permitsJob, settingsSchema } from "../domain"
import { handleAuth, isAdmin } from "./auth"
import { allowTracking, canTrack, handleCap, verifyCap } from "./cap"
import { codes, db, devices, jobs, printers as registry, required } from "./db"
import {
  changeKey,
  claimSchema,
  deviceChange,
  deviceHash,
  deviceSettings,
  registerDevice,
  registration,
  stations,
  updateDevice,
  type Disconnect
} from "./devices"
import { HttpError } from "./http"
import {
  catalog,
  claim,
  destination,
  eventSchema,
  heartbeat,
  heartbeatSchema,
  history,
  jobRecord,
  onlinePrinters,
  printQueue,
  report,
  resolve,
  status
} from "./queue"
import { jobClient, type Visitor } from "./visitor"

const origin = new URL(required("APP_URL")).origin
const storage = {
  endpoint: required("S3_ENDPOINT"),
  region: process.env.S3_REGION || "us-east-1",
  accessKeyId: required("S3_ACCESS_KEY_ID"),
  secretAccessKey: required("S3_SECRET_ACCESS_KEY"),
  bucket: required("S3_BUCKET")
}
const bucket = new S3Client(storage)
const downloads = new S3Client({ ...storage, endpoint: process.env.S3_PUBLIC_ENDPOINT || storage.endpoint })
const codeSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(64),
    enabled: z.boolean(),
    printerId: z.uuid().nullable(),
    colorMode: z.enum(colorModes),
    startsAt: z.iso.datetime(),
    expiresAt: z.iso.datetime().nullable()
  })
  .refine(value => !value.expiresAt || Date.parse(value.expiresAt) > Date.parse(value.startsAt))
const idSchema = z.string().regex(/^[0-9A-F]{16}$/)
const json = (data: unknown) => Response.json(data, { headers: { "Cache-Control": "no-store" } })
const ok = () => json({ ok: true })
export const maxPdf = 30 * 1024 * 1024

function existingCode(id: string) {
  return and(eq(codes.id, id), isNull(codes.deletedAt))
}

async function access(request: Request, executor: Pick<typeof db, "select"> = db) {
  const id = z.uuid().safeParse(request.headers.get("x-print-access"))
  if (!id.success) throw new HttpError(403, "expired")
  const [code] = await executor
    .select()
    .from(codes)
    .where(
      and(
        existingCode(id.data),
        eq(codes.enabled, true),
        lte(codes.startsAt, sql`clock_timestamp()`),
        or(isNull(codes.expiresAt), gt(codes.expiresAt, sql`clock_timestamp()`))
      )
    )
    .for("share")
  if (!code) throw new HttpError(403, "expired")
  return code
}

async function submit(request: Request, wake: (id: string) => void, source: Visitor) {
  const code = await access(request)
  const submission = z.uuid().parse(request.headers.get("idempotency-key"))
  const [known] = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.submission, submission), eq(jobs.access, code.id)))
  const verified = await verifyCap(request.headers.get("x-cap-token") ?? "")
  if (known) return json(verified ? await allowTracking(known.id) : known)
  if (!verified) throw new HttpError(403, "captcha")
  const settings = settingsSchema.parse(JSON.parse(request.headers.get("x-print-settings") ?? "{}"))
  const target = z.uuid().parse(request.headers.get("x-printer-id")).toLowerCase()
  if (!permitsJob(code, target, settings)) throw new HttpError(403, "restricted")
  const selected = await db.transaction(tx => destination(tx, target, settings))
  const data = new Uint8Array(await request.arrayBuffer())
  if (data.length > maxPdf) throw new HttpError(413, "large")
  if (
    request.headers.get("content-type") !== "application/pdf" ||
    Buffer.from(data.subarray(0, 5)).toString() !== "%PDF-"
  ) {
    throw new HttpError(400, "pdf")
  }
  let pages: number
  try {
    const pdf = await PDFDocument.load(data, { throwOnInvalidObject: true, updateMetadata: false })
    pages = pdf.getPages().length
  } catch {
    throw new HttpError(400, "pdf")
  }
  if (!pages || pages > 200 || pages * settings.copies > 500) throw new HttpError(400, "pages")
  const id = randomBytes(8).toString("hex").toUpperCase()
  const objectKey = `jobs/${crypto.randomUUID()}.pdf`
  const sha256 = createHash("sha256").update(data).digest("hex")
  const file = bucket.file(objectKey)
  await file.write(data, { type: "application/pdf" })
  try {
    const result = await db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(782816, hashtext(${selected.deviceId}))`)
      const current = await access(request, tx)
      if (!permitsJob(current, target, settings)) throw new HttpError(403, "restricted")
      const printer = await destination(tx, target, settings)
      const [inserted] = await tx
        .insert(jobs)
        .values({
          id,
          submission,
          access: code.id,
          objectKey,
          sha256,
          settings,
          pages,
          state: "queued",
          target,
          destination: printer.name,
          deviceId: printer.deviceId,
          printer: printer.localName,
          client: jobClient(request.headers, source)
        })
        .onConflictDoNothing({ target: jobs.submission })
        .returning({ id: jobs.id })
      if (inserted) return inserted
      const [prior] = await tx
        .select({ id: jobs.id })
        .from(jobs)
        .where(and(eq(jobs.submission, submission), eq(jobs.access, code.id)))
      if (!prior) throw new HttpError(409, "stale")
      return prior
    })
    if (result.id !== id) await file.delete()
    else wake(selected.deviceId)
    return json(await allowTracking(result.id))
  } catch (error) {
    if (error instanceof HttpError) await file.delete()
    throw error
  }
}

async function admin(request: Request, path: string, disconnect: Disconnect) {
  if (!(await isAdmin(request))) throw new HttpError(401, "unauthorized")
  if (request.method === "GET" && path === "/api/admin") {
    const [allCodes, allStations, printers, queue] = await Promise.all([
      db.select().from(codes).where(isNull(codes.deletedAt)).orderBy(desc(codes.startsAt)),
      stations(),
      catalog(),
      printQueue()
    ])
    return json({
      codes: allCodes.map(code => ({ ...code, url: `${origin}/#access=${code.id}` })),
      stations: allStations,
      printers,
      jobs: queue
    })
  }
  if (request.method === "GET" && path === "/api/admin/jobs") {
    const before = new URL(request.url).searchParams.get("before")
    return json(await history(before === null ? null : z.int().positive().parse(Number(before))))
  }
  const record = /^\/api\/admin\/jobs\/([0-9A-F]{16})(\/pdf)?$/.exec(path)
  if (request.method === "GET" && record) {
    const [, id, pdf] = record
    if (!pdf) return json(await jobRecord(id))
    const [job] = await db.select({ key: jobs.objectKey }).from(jobs).where(eq(jobs.id, id))
    if (!job) throw new HttpError(404, "missing")
    const file = bucket.file(job.key)
    if (!(await file.exists())) throw new HttpError(404, "missing")
    return new Response(file.stream(), {
      headers: {
        "Content-Type": "application/pdf",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Content-Disposition": `inline; filename="${id}.pdf"`
      }
    })
  }
  if (request.method === "POST" && path === "/api/admin/devices") {
    const { remark } = registration.parse(await request.json())
    return json(await registerDevice(remark))
  }
  if (request.method === "PATCH" && path === "/api/admin/devices") {
    await updateDevice(deviceSettings.parse(await request.json()))
    return ok()
  }
  if (request.method === "DELETE" && path === "/api/admin/devices") {
    await changeKey(deviceChange.parse(await request.json()), "delete", disconnect)
    return ok()
  }
  if (request.method === "POST" && (path === "/api/admin/devices/rotate" || path === "/api/admin/devices/revoke")) {
    const input = deviceChange.parse(await request.json())
    return json(await changeKey(input, path.endsWith("/revoke") ? "revoke" : "rotate", disconnect))
  }
  if (request.method === "POST" && path === "/api/admin/resolve") {
    const input = z
      .object({ id: idSchema, attempt: z.int(), state: z.enum(["queued", "completed", "failed"]) })
      .parse(await request.json())
    await resolve(input.id, input.attempt, input.state)
    return ok()
  }
  if (request.method === "DELETE" && path.startsWith("/api/admin/codes/")) {
    const id = z.uuid().parse(path.slice("/api/admin/codes/".length))
    const [deleted] = await db
      .update(codes)
      .set({ enabled: false, deletedAt: sql`now()` })
      .where(existingCode(id))
      .returning({ id: codes.id })
    if (!deleted) throw new HttpError(404, "code_missing")
    return ok()
  }
  if (request.method === "PATCH" && path.startsWith("/api/admin/codes/")) {
    const id = z.uuid().parse(path.slice("/api/admin/codes/".length))
    const values = z.strictObject({ enabled: z.boolean() }).parse(await request.json())
    const [updated] = await db.update(codes).set(values).where(existingCode(id)).returning()
    if (!updated) throw new HttpError(404, "code_missing")
    return json(updated)
  }
  if (
    (request.method === "POST" && path === "/api/admin/codes") ||
    (request.method === "PUT" && path.startsWith("/api/admin/codes/"))
  ) {
    const code = codeSchema.parse(await request.json())
    if (code.printerId) {
      const [printer] = await db
        .select({ color: registry.color })
        .from(registry)
        .innerJoin(devices, eq(devices.id, registry.deviceId))
        .where(and(eq(registry.id, code.printerId), isNull(devices.deletedAt)))
      if (!printer || (code.colorMode === "color" && !printer.color)) throw new HttpError(409, "capability")
    }
    const values = {
      ...code,
      startsAt: new Date(code.startsAt),
      expiresAt: code.expiresAt ? new Date(code.expiresAt) : null
    }
    if (request.method === "POST") {
      return json(
        (
          await db
            .insert(codes)
            .values({ id: crypto.randomUUID(), ...values })
            .returning()
        )[0]
      )
    }
    const id = z.uuid().parse(path.slice("/api/admin/codes/".length))
    const [updated] = await db.update(codes).set(values).where(existingCode(id)).returning()
    if (!updated) throw new HttpError(404, "code_missing")
    return json(updated)
  }
  throw new HttpError(404, "missing")
}

export async function api(
  request: Request,
  path: string,
  wake: (id?: string) => void,
  disconnect: Disconnect,
  source: Visitor
) {
  const method = request.method
  if (request.headers.has("origin") && request.headers.get("origin") !== origin && method !== "GET") {
    throw new HttpError(403, "origin")
  }
  if (path === "/api/health") {
    await db.execute(sql`select 1`)
    return ok()
  }
  if (path.startsWith("/api/auth/")) return handleAuth(request, source.ip ?? "unknown")
  if (path.startsWith("/api/cap/")) return handleCap(request)
  if (path.startsWith("/api/admin")) {
    const response = await admin(request, path, disconnect)
    if (path.endsWith("/resolve") || (path === "/api/admin/devices" && method === "PATCH")) wake()
    return response
  }
  if (path === "/api/access" && method === "GET") {
    const code = await access(request)
    const printers = await onlinePrinters(code)
    return json({
      name: code.name,
      expiresAt: code.expiresAt,
      fixedPrinter: code.printerId !== null,
      colorMode: code.colorMode,
      printers
    })
  }
  if (path === "/api/jobs" && method === "POST") return submit(request, wake, source)
  if (path.startsWith("/api/jobs/") && method === "GET") {
    const id = idSchema.parse(path.slice(10))
    const trackingToken = request.headers.get("x-job-token")
    if (trackingToken && canTrack(id, trackingToken)) return json({ ...(await status(id)), trackingToken })
    if (!(await verifyCap(request.headers.get("x-cap-token") ?? ""))) throw new HttpError(403, "captcha")
    const job = await status(id)
    return json({ ...job, ...(await allowTracking(id)) })
  }
  if (path.startsWith("/api/device/") && method === "POST") {
    const hash = deviceHash(request)
    const body = await request.json()
    if (path === "/api/device/heartbeat") {
      await heartbeat(heartbeatSchema.parse(body), hash)
      return ok()
    }
    if (path === "/api/device/claim") {
      const claimed = await claim(claimSchema.parse(body).deviceId, hash)
      if (!claimed) return json({ job: null })
      const { objectKey, ...job } = claimed
      return json({ job: { ...job, url: downloads.file(objectKey).presign({ expiresIn: 120 }) } })
    }
    if (path === "/api/device/event") {
      const event = eventSchema.parse(body)
      const deviceId = await report(event, hash)
      if (!deviceId) throw new HttpError(409, "stale")
      if (event.state === "completed" || event.state === "retry") wake(deviceId)
      return ok()
    }
  }
  throw new HttpError(404, "missing")
}
