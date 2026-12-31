import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { permitsJob, settingsSchema } from "@x-printer/shared"
import { and, eq, gt, isNull, lte, or, sql } from "drizzle-orm"
import { Hono } from "hono"
import { z } from "zod"
import { allowTracking, canTrack, verifyCap } from "@/api/cap"
import { codes, db, jobs } from "@/api/db"
import { type ApiEnv, getOnly, HttpError, idSchema, json } from "@/api/http"
import {
  type Submitter,
  confirmReload,
  destination,
  onlinePrinters,
  reloadInput,
  resolveReview,
  reviewInput,
  status
} from "@/api/queue"
import { wake } from "@/api/websocket"
import { maxPdf, storedName } from "@/api/storage"
import { checksum, enqueue, readPdf } from "@/api/submission"
import { jobClient } from "@/api/visitor"

async function access(value: string | null, executor: Pick<typeof db, "select"> = db) {
  const id = z.uuid().safeParse(value)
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
  const code = await access(context.req.raw.headers.get("x-print-access"))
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
  const code = await access(context.req.raw.headers.get("x-print-access"))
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
  if (trackingToken && canTrack(id, trackingToken)) return json({ ...(await status(id, "public")), trackingToken })
  if (!(await verifyCap(context.req.header("x-cap-token") ?? ""))) throw new HttpError(403, "captcha")
  const job = await status(id, "public")
  return json({ ...job, ...(await allowTracking(id)) })
})

jobRoutes.post("/jobs/:id/:decision{resolve|confirm-reload|cancel-reload}", async context => {
  const id = idSchema.parse(context.req.param("id"))
  if (!canTrack(id, context.req.header("x-job-token") ?? "")) throw new HttpError(403, "captcha")
  const submission = z.uuid().parse(context.req.header("x-job-submission"))
  const body = await context.req.raw.json()
  const job = await db.transaction(tx => {
    const owner: Submitter = {
      submission,
      async authorizeRequeue(codeId, target, settings) {
        const code = await access(codeId, tx)
        if (!permitsJob(code, target, settings)) throw new HttpError(403, "restricted")
      }
    }
    if (context.req.param("decision") === "resolve") return resolveReview(tx, id, reviewInput.parse(body), owner)
    const { attempt } = reloadInput.parse(body)
    return confirmReload(tx, id, attempt, owner, context.req.param("decision") === "cancel-reload")
  })
  wake(job.deviceId)
  return json({ id, state: job.state })
})

jobRoutes.post("/jobs", async context => {
  const request = context.req.raw
  const code = await access(request.headers.get("x-print-access"))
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
  const sha256 = checksum(data)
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
  if (request.headers.get("content-type") !== "application/pdf") throw new HttpError(400, "pdf")
  const pdf = await readPdf(data)
  const result = await enqueue({
    selected,
    data,
    fileName: storedName(request.headers.get("x-print-file")),
    sha256,
    submission,
    settings,
    pages: pdf.getPageCount(),
    client: jobClient(request.headers, context.env.source),
    async authorize(tx) {
      const current = await access(request.headers.get("x-print-access"), tx)
      if (!permitsJob(current, target, settings)) throw new HttpError(403, "restricted")
      return { access: code.id }
    }
  })
  if (result) return json(await allowTracking(result.id))
  const [prior] = await db.select(fields).from(jobs).where(eq(jobs.submission, submission))
  return json(await allowTracking(replay(prior).id))
})
