import { createHash, randomBytes } from "node:crypto"
import type { JobClient, Settings } from "@x-printer/shared"
import { sql } from "drizzle-orm"
import { PDFDocument } from "pdf-lib"
import { db, jobs, type printers } from "@/api/db"
import { HttpError } from "@/api/http"
import { destination, type Transaction } from "@/api/queue"
import { bucket, maxPdf } from "@/api/storage"
import { wake } from "@/api/websocket"

export const checksum = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")

export async function readPdf(data: Uint8Array) {
  if (data.length > maxPdf) throw new HttpError(413, "large")
  if (
    Buffer.from(data.subarray(0, 5)).toString() !== "%PDF-" ||
    !/%%EOF\s*$/.test(Buffer.from(data.subarray(-1024)).toString("latin1"))
  )
    throw new HttpError(400, "pdf")
  try {
    const pdf = await PDFDocument.load(data, { throwOnInvalidObject: true, updateMetadata: false })
    const pages = pdf.getPages().length
    if (!pages || pages > 200) throw new HttpError(400, "pages")
    return pdf
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(400, "pdf")
  }
}

type Submission = {
  selected: typeof printers.$inferSelect
  data: Uint8Array
  fileName: string | null
  sha256: string
  pages: number
  settings: Settings
  client: JobClient
  submission: string
  request?: { requestId: string; requestHash: string }
  authorize: (tx: Transaction) => Promise<{ access: string } | { apiKeyId: string }>
}

export async function enqueue({ selected, data, authorize, request, ...job }: Submission) {
  if (data.length > maxPdf) throw new HttpError(413, "large")
  if (!job.pages || job.pages > 200 || job.pages * job.settings.copies > 500) throw new HttpError(400, "pages")
  const objectKey = `jobs/${crypto.randomUUID()}.pdf`
  const file = bucket.file(objectKey)
  await file.write(data, { type: "application/pdf" })
  try {
    const result = await db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(782816, hashtext(${selected.deviceId}))`)
      const owner = await authorize(tx)
      const printer = await destination(tx, selected.id, job.settings)
      if ("apiKeyId" in owner && printer.name !== selected.name) throw new HttpError(409, "printer_changed")
      const [inserted] = await tx
        .insert(jobs)
        .values({
          ...job,
          ...request,
          ...owner,
          id: randomBytes(8).toString("hex").toUpperCase(),
          objectKey,
          state: "queued",
          target: printer.id,
          destination: printer.name,
          deviceId: printer.deviceId,
          printer: printer.localName
        })
        .onConflictDoNothing({ target: request ? [jobs.apiKeyId, jobs.requestId] : jobs.submission })
        .returning({ id: jobs.id })
      return inserted
    })
    if (result) wake(selected.deviceId)
    else await file.delete()
    return result
  } catch (error) {
    if (error instanceof HttpError) await file.delete()
    throw error
  }
}
