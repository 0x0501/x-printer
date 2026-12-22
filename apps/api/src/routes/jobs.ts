import { createHash, randomBytes } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { permitsJob, settingsSchema } from "@x-printer/shared"
import { and, eq, gt, isNull, lte, or, sql } from "drizzle-orm"
import { Hono } from "hono"
import { PDFDocument } from "pdf-lib"
import { z } from "zod"
import { allowTracking, canTrack, verifyCap } from "@/api/cap"
import { codes, db, jobs } from "@/api/db"
import { type ApiEnv, getOnly, HttpError, idSchema, json } from "@/api/http"
import { destination, onlinePrinters, status } from "@/api/queue"
import { bucket, maxPdf } from "@/api/storage"
import { jobClient } from "@/api/visitor"
import { wake } from "@/api/websocket"

async function access(request: Request, executor: Pick<typeof db, "select"> = db) {
  const id = z.uuid().safeParse(request.headers.get("x-print-access"))
  if (!id.success) throw new HttpError(403, "expired")
  const [code] = await executor
    .select()
    .from(codes)
    .where(
      and(
        eq(codes.id, id.data),
        isNull(codes.deletedAt),
        eq(codes.enabled, true),
        lte(codes.startsAt, sql`clock_timestamp()`),
        or(isNull(codes.expiresAt), gt(codes.expiresAt, sql`clock_timestamp()`))
      )
    )
    .for("share")
  if (!code) throw new HttpError(403, "expired")
  return code
}

export const jobRoutes = new Hono<ApiEnv>()

jobRoutes.get("/access", getOnly, async context => {
  const code = await access(context.req.raw)
  const printers = await onlinePrinters(code)
  return json({
    submissionScope: createHash("sha256").update(code.id).digest("hex"),
    name: code.name,
    expiresAt: code.expiresAt,
    fixedPrinter: code.printerId !== null,
    colorMode: code.colorMode,
    printers
  })
})

jobRoutes.get("/submission", getOnly, async context => {
  const code = await access(context.req.raw)
  const submission = z.uuid().parse(context.req.header("idempotency-key"))
  const [job] = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.submission, submission), eq(jobs.access, code.id)))
  return json({ id: job?.id ?? null })
})

jobRoutes.get("/jobs/:id", getOnly, async context => {
  const id = idSchema.parse(context.req.param("id"))
  const trackingToken = context.req.header("x-job-token")
  if (trackingToken && canTrack(id, trackingToken)) return json({ ...(await status(id)), trackingToken })
  if (!(await verifyCap(context.req.header("x-cap-token") ?? ""))) throw new HttpError(403, "captcha")
  const job = await status(id)
  return json({ ...job, ...(await allowTracking(id)) })
})

jobRoutes.post("/jobs", async context => {
  const request = context.req.raw
  const code = await access(request)
  const submission = z.uuid().parse(request.headers.get("idempotency-key"))
  const fields = { id: jobs.id, access: jobs.access, sha256: jobs.sha256, target: jobs.target, settings: jobs.settings }
  const [known] = await db.select(fields).from(jobs).where(eq(jobs.submission, submission))
  const verified = await verifyCap(request.headers.get("x-cap-token") ?? "")
  if (!known && !verified) throw new HttpError(403, "captcha")
  if (known && known.access !== code.id) throw new HttpError(409, "submission_conflict")
  const settings = settingsSchema.parse(JSON.parse(request.headers.get("x-print-settings") ?? "{}"))
  const target = z.uuid().parse(request.headers.get("x-printer-id")).toLowerCase()
  const data = new Uint8Array(await request.arrayBuffer())
  if (data.length > maxPdf) throw new HttpError(413, "large")
  const sha256 = createHash("sha256").update(data).digest("hex")
  function replay(prior: typeof known | undefined) {
    if (
      !prior ||
      prior.access !== code.id ||
      prior.sha256 !== sha256 ||
      prior.target !== target ||
      !isDeepStrictEqual(prior.settings, settings)
    )
      throw new HttpError(409, "submission_conflict")
    return { id: prior.id }
  }
  if (known) {
    const result = replay(known)
    return json(verified ? await allowTracking(result.id) : result)
  }
  if (!permitsJob(code, target, settings)) throw new HttpError(403, "restricted")
  const selected = await db.transaction(tx => destination(tx, target, settings))
  if (
    request.headers.get("content-type") !== "application/pdf" ||
    Buffer.from(data.subarray(0, 5)).toString() !== "%PDF-" ||
    !/%%EOF\s*$/.test(Buffer.from(data.subarray(-1024)).toString("latin1"))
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
          client: jobClient(request.headers, context.env.source)
        })
        .onConflictDoNothing({ target: jobs.submission })
        .returning({ id: jobs.id })
      if (inserted) return inserted
      const [prior] = await tx.select(fields).from(jobs).where(eq(jobs.submission, submission))
      return replay(prior)
    })
    if (result.id !== id) await file.delete()
    else wake(selected.deviceId)
    return json(await allowTracking(result.id))
  } catch (error) {
    if (error instanceof HttpError) await file.delete()
    throw error
  }
})
